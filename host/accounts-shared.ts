import { Api } from 'teleproto';
import { bool, integer, invalid, snapshotEntity, text, type CallScope, type Fields } from './api';

export const optionalText = (value: unknown): string | undefined => value === undefined ? undefined : text(value);
export const optionalInt = (value: unknown): number | undefined => value === undefined ? undefined : integer(value, 0, 0x7fffffff);
export const optionalBool = (value: unknown): boolean | undefined => value === undefined ? undefined : bool(value);

export function userPeer(value: Api.TypeInputPeer): Api.InputPeerUser | Api.InputPeerSelf | Api.InputPeerUserFromMessage {
  // invoke() resolves InputUser fields through getInputEntity, which accepts InputPeerSelf/FromMessage.
  if (value instanceof Api.InputPeerUser || value instanceof Api.InputPeerSelf || value instanceof Api.InputPeerUserFromMessage) return value;
  return invalid('Expected a user');
}

export function snapshotUser(value: Api.TypeUser | undefined, s: CallScope): Fields | null {
  return value instanceof Api.User ? snapshotEntity(value, s) : null;
}
