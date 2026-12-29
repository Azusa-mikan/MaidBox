import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const flags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrayAsGenericType;
const sorted = entries => Object.fromEntries([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const location = symbol => symbol.valueDeclaration ?? symbol.declarations?.[0];
const projectFile = (root, file) => relative(root, file).split(sep).join('/');
const fail = message => { throw new Error(message); };
const snake = name => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

export function describeMethods(root, install, methods, rules = {}) {
  const host = resolve(root, 'host');
  const apiPath = resolve(host, 'api.ts');
  const telegram = resolve(install, 'client/TelegramClient.d.ts');
  const tl = resolve(install, 'tl/generated/api.d.ts');
  const domains = [...new Set(Object.values(methods).map(m => m.domain).filter(Boolean))];
  const paths = Object.fromEntries(domains.map(domain => [domain, resolve(host, `${domain}.ts`)]));
  const program = ts.createProgram([...Object.values(paths), apiPath, telegram, tl], {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ESNext, strict: true,
    typeRoots: [resolve(root, 'node_modules/@types'), resolve(install, '../@types')], types: ['node'],
    paths: {teleproto: [resolve(install, 'index.d.ts')], 'teleproto/*': [resolve(install, '*')]},
  });
  const checker = program.getTypeChecker();
  const moduleExports = (file) => {
    const source = program.getSourceFile(file);
    const symbol = source && checker.getSymbolAtLocation(source);
    if (!symbol) fail(`Missing TypeScript module ${projectFile(root, file)}`);
    return new Map(checker.getExportsOfModule(symbol).map(symbol => [symbol.name, symbol]));
  };
  const aliases = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const typeOf = symbol => checker.getTypeOfSymbolAtLocation(symbol, location(symbol));
  const handlerSymbol = moduleExports(apiPath).get('Handler');
  if (!handlerSymbol) fail('host/api.ts must export Handler');
  const handlerType = checker.getDeclaredTypeOfSymbol(aliases(handlerSymbol));
  const exportsByDomain = Object.fromEntries(domains.map(d => [d, moduleExports(paths[d])]));
  const handlers = new Map(), invalid = [];
  for (const [name, {domain}] of Object.entries(methods)) {
    if (!domain) continue;
    const symbol = aliases(exportsByDomain[domain].get(name));
    if (!location(symbol ?? {})) invalid.push(`${domain}.${name}: missing function export`);
    else {
      const type = typeOf(symbol);
      if (!checker.getSignaturesOfType(type, ts.SignatureKind.Call).length || type.flags & ts.TypeFlags.Any ||
          !checker.isTypeAssignableTo(type, handlerType)) invalid.push(`${domain}.${name}: expected ${checker.typeToString(handlerType)}, received ${checker.typeToString(type)}`);
      else handlers.set(name, location(symbol));
    }
  }
  if (invalid.length) fail(`Invalid high-level adapters:\n${invalid.join('\n')}`);

  const portable = text => text.replaceAll(install + sep, 'teleproto/').replaceAll(resolve(root) + sep, 'bridge/');
  const native = symbol => {
    const declaration = location(symbol ?? {});
    if (!declaration || ts.isSourceFile(declaration) || ts.isModuleDeclaration(declaration)) return;
    const file = declaration.getSourceFile().fileName;
    if (!file.startsWith(install + sep)) return;
    return `${projectFile(install, file)}#${portable(checker.getFullyQualifiedName(symbol).replace(/^"[^"]+"\./, ''))}`;
  };
  const typeString = (type, node) => portable(checker.typeToString(type, node, flags));
  const memberType = (member, node) => checker.getTypeOfSymbolAtLocation(member, location(member) ?? node);
  function memberKey(member) {
    const computed = /^__@(.+)@\d+$/.exec(member.name);
    if (!computed) return member.name;
    // The computed property's escaped name includes a process-local symbol ID.
    const expression = location(member)?.name?.expression;
    const key = expression && aliases(checker.getSymbolAtLocation(expression));
    return `[${key ? portable(checker.getFullyQualifiedName(key)) : computed[1]}]`;
  }
  function shape(type, node) {
    return sorted(checker.getPropertiesOfType(checker.getNonNullableType(type)).map(p => [memberKey(p),
      `${p.flags & ts.SymbolFlags.Optional ? '?' : ''}${typeString(memberType(p, node), node)}`]));
  }
  function optionShape(type, node) {
    // Walk record alternatives, not classes, arrays, primitives or unbound generics.
    return (type.isUnion() ? type.types : [type]).filter(item => {
      return !!(item.flags & ts.TypeFlags.Object) && !checker.isArrayType(item) &&
        !checker.getSignaturesOfType(item, ts.SignatureKind.Call).length &&
        (!!(item.objectFlags & ts.ObjectFlags.Mapped) ||
          item.getSymbol()?.declarations?.some(d => ts.isInterfaceDeclaration(d) || ts.isTypeLiteralNode(d)));
    }).map(item => shape(item, node));
  }
  function signature(s) {
    const declaration = s.getDeclaration();
    const parameters = s.getParameters().flatMap(p => {
      const details = optionShape(memberType(p, declaration), declaration);
      return details.length ? [[p.name, details]] : [];
    });
    return {type: portable(checker.signatureToString(s, declaration, flags)), ...(parameters.length ? {parameters: sorted(parameters)} : {})};
  }
  function describe(symbol) {
    const type = typeOf(symbol), declaration = location(symbol);
    const calls = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    const constructors = checker.getSignaturesOfType(type, ts.SignatureKind.Construct);
    if (calls.length) return {calls: calls.map(signature)};
    if (constructors.length) {
      const fields = shape(checker.getDeclaredTypeOfSymbol(symbol), declaration);
      return {constructors: constructors.map(signature), fields};
    }
    return {type: typeString(type, declaration)};
  }

  // Start at actual named adapters, following trusted local references (including re-exports).
  const definitions = new Map();
  const dependencies = new Map();
  function walk(entry) {
    if (dependencies.has(entry)) return dependencies.get(entry);
    const direct = new Set(), edges = new Set();
    dependencies.set(entry, {direct, edges});
    function visit(node) {
      if (ts.isIdentifier(node)) {
        const symbol = aliases(checker.getSymbolAtLocation(node));
        const decl = location(symbol ?? {});
        const key = native(symbol);
        if (key && !(symbol.flags & ts.SymbolFlags.NamespaceModule)) {
          if (!definitions.has(key)) definitions.set(key, describe(symbol));
          direct.add(key);
        } else if (decl && decl !== entry && decl.getSourceFile().fileName.startsWith(host + sep) &&
                   !decl.getSourceFile().fileName.endsWith(`${sep}generated.ts`) &&
                   (ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl))) {
          const top = ts.isVariableDeclaration(decl) ? ts.isVariableStatement(decl.parent.parent) &&
            ts.isSourceFile(decl.parent.parent.parent) : ts.isSourceFile(decl.parent);
          if (top) edges.add(decl);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(entry);
    return {direct, edges};
  }
  function closure(entry) {
    const found = new Set(), seen = new Set();
    function chase(decl) {
      if (seen.has(decl)) return;
      seen.add(decl);
      const {direct, edges} = walk(decl);
      for (const key of direct) found.add(key);
      for (const edge of edges) chase(edge);
    }
    chase(entry);
    return [...found].sort();
  }
  const uses = sorted([...handlers.entries()].map(([name, symbol]) => [name, closure(symbol)]));

  function track(symbol) {
    const key = native(symbol);
    if (!key) fail(`Expected a Teleproto declaration for ${symbol?.name}`);
    if (!definitions.has(key)) definitions.set(key, describe(symbol));
    return key;
  }
  const client = checker.getDeclaredTypeOfSymbol(moduleExports(telegram).get('TelegramClient'));
  const api = moduleExports(tl).get('Api');
  const clientMember = key => checker.getPropertyOfType(client, key);
  const apiMember = key => key.split('.').reduce((parent, part) => parent &&
    checker.getExportsOfModule(parent).find(symbol => symbol.name === part), api);
  function pythonType(type, node, input = false) {
    if (!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
      const name = type.aliasSymbol?.name ?? type.getSymbol()?.name;
      if (input && ['EntityLike', 'TypeEntityLike'].includes(name)) return 'Peer';
      if (!input && name === 'User' && native(type.getSymbol())) return 'User';
      if (checker.isArrayType(type)) {
        const [item] = checker.getTypeArguments(type);
        return `list[${pythonType(item, node, input)}]`;
      }
      if (type.isUnion()) return [...new Set(type.types.map(member => pythonType(member, node, input)))].join(' | ');
      if (type.flags & ts.TypeFlags.NumberLike) return 'float';
      if (type.flags & ts.TypeFlags.StringLike) return 'str';
      if (type.flags & ts.TypeFlags.BooleanLike) return 'bool';
      if (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Undefined)) return 'None';
    }
    return fail(`Cannot infer Python ${input ? 'input' : 'result'} for ${typeString(type, node)}`);
  }
  const inferred = {};
  for (const [key, rule] of Object.entries(rules)) {
    const raw = key.includes('.');
    const symbol = raw ? apiMember(key) : clientMember(key);
    if (!symbol) fail(`Missing native method declaration: ${key}`);
    const name = rule.name ?? snake(symbol.name);
    if (Object.hasOwn(methods, name) || Object.hasOwn(inferred, name)) fail(`Duplicate public method: ${name}`);
    const node = location(symbol);
    const calls = checker.getSignaturesOfType(typeOf(symbol), raw ? ts.SignatureKind.Construct : ts.SignatureKind.Call);
    const call = calls[rule.overload ?? 0];
    if (!call || calls.length > 1 && rule.overload === undefined) fail(`Select a native overload for ${key}`);
    const instance = raw && checker.getDeclaredTypeOfSymbol(symbol);
    const parameters = raw ? checker.getPropertiesOfType(checker.getNonNullableType(typeOf(call.parameters[0]))).map(p => {
      // Teleproto constructors are Partial so fromReader can construct empty objects. Instance members preserve TL requiredness.
      return checker.getPropertyOfType(instance, p.name) ?? fail(`Missing TL field ${key}.${p.name}`);
    }) : call.parameters;
    const {omit = [], rename = {}} = rule;
    for (const key of [...omit, ...Object.keys(rename)]) {
      if (!parameters.some(p => p.name === key)) fail(`Stale native parameter override: ${name}.${key}`);
    }
    const args = [], options = [];
    for (const p of parameters) {
      const declaration = location(p);
      const optional = !!(p.flags & ts.SymbolFlags.Optional) || !!(declaration && ts.isParameter(declaration) &&
        (declaration.questionToken || declaration.initializer));
      if (omit.includes(p.name)) {
        if (!optional) fail(`Cannot omit required native field: ${name}.${p.name}`);
        options.push([p.name, null]);
        continue;
      }
      const param = rename[p.name] ?? snake(p.name);
      const parameterType = memberType(p, node);
      const t = pythonType(optional ? checker.getNonNullableType(parameterType) : parameterType, node, true);
      args.push([param, optional ? `${t} | None` : t, ...(optional ? ['None'] : [])]);
      options.push([p.name, param, t, optional]);
    }
    const returnType = raw ? typeOf(checker.getPropertyOfType(instance, '__response')) : checker.getAwaitedType(checker.getReturnTypeOfSignature(call));
    const returns = pythonType(returnType, node);
    const docSource = rule.docFrom ? clientMember(rule.docFrom) : symbol;
    const deps = [track(symbol)];
    if (docSource !== symbol) deps.push(track(docSource));
    const signatureDoc = !raw ? call.getDocumentationComment(checker) : [];
    const doc = ts.displayPartsToString(signatureDoc.length ? signatureDoc : docSource.getDocumentationComment(checker))
      .split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim().replace(/\{@link ([^}\s]+)\}/g, '$1');
    inferred[name] = {args, returns, doc: doc || `${name[0].toUpperCase()}${name.slice(1).replaceAll('_', ' ')}.`,
      direct: {key, raw, options}};
    uses[name] = deps.sort();
  }
  for (const [name, method] of Object.entries(methods)) {
    if (method.returns !== undefined) continue;
    const symbol = aliases(exportsByDomain[method.domain].get(name));
    const [call] = checker.getSignaturesOfType(typeOf(symbol), ts.SignatureKind.Call);
    const result = checker.getAwaitedType(checker.getReturnTypeOfSignature(call));
    inferred[name] = {...method, returns: pythonType(result, location(symbol))};
  }
  return {inferred, snapshot: {uses: sorted(Object.entries(uses)), declarations: sorted(definitions)}};
}

export function requireSameSignatures(expected, actual) {
  const changes = [];
  const compare = (label, before, after, owners = () => []) => {
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const action = !Object.hasOwn(before, key) ? 'added' : !Object.hasOwn(after, key) ? 'removed' :
        JSON.stringify(before[key]) === JSON.stringify(after[key]) ? undefined : 'changed';
      if (action) {
        const methods = owners(key);
        changes.push(`${action} ${label} ${key}${methods.length ? ` [${methods.join(', ')}]` : ''}`);
      }
    }
  };
  compare('Teleproto declaration', expected.declarations, actual.declarations, key =>
    [...new Set([...Object.entries(expected.uses), ...Object.entries(actual.uses)].filter(([, keys]) => keys.includes(key)).map(([name]) => name))]);
  compare('adapter dependency set', expected.uses, actual.uses);
  if (changes.length) fail(`High-level SDK signature drift:\n${changes.join('\n')}\nReview the changes before running generate-methods.mjs --update-signatures <telebox-root>.`);
}
