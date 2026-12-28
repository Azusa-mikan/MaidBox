import { readFileSync } from 'node:fs';
import { RAW_REQUESTS } from '../host/generated';

export default {
  watch: ['../stubs/telebox-stubs/_raw.pyi'],
  load([file]: string[]) {
    const [, functions] = readFileSync(file, 'utf8').split('\nclass functions:\n');
    const rows = [];
    let namespace = '', name = '', result = '';
    for (const line of functions.split('\n')) {
      const group = /^    class (\w+):$/.exec(line);
      const request = /^        class (\w+)\(Request\[(.+)\]\):$/.exec(line);
      const constructor = /^            def __init__\(_obj, \/(?:, \*, (.*))?\) -> None: \.\.\.$/.exec(line);
      if (group) namespace = group[1];
      if (request) [, name, result] = request;
      if (constructor) rows.push({ name: `${namespace}.${name}`, parameters: constructor[1] ?? '', result });
    }
    const expected = Object.values(RAW_REQUESTS).map(rule => rule.name).sort();
    if (JSON.stringify(rows.map(row => row.name).sort()) !== JSON.stringify(expected)) {
      throw new Error('Raw API request stubs do not match the runtime schema');
    }
    return rows;
  },
};
