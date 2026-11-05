/**
 * Account fields are removed from everything the API returns (design.md §6): the UI never
 * needs them and they identify the user's account. The rules live in the model package so the
 * adapters apply the same ones while parsing.
 */
import { containsPrivateValue as contains } from '@agent-observer/model';

export {
  containsPrivateValue,
  isIdValue,
  PRIVATE_KEYS,
  redactValues,
  scrubPrivate,
  stripPrivate,
} from '@agent-observer/model';

/**
 * Cheap pre-check (design.md §6): a query containing a whole account value or a distinctive
 * e-mail local part is refused. Pieces of a value need no rule: the store matches the masked
 * text (`SearchFilter.privateValues`), where a value reads `[redacted:…]`.
 */
export function searchRevealsPrivate(q: string, values: readonly string[]): boolean {
  return values.length > 0 && contains(q, values);
}
