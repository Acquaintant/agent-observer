/**
 * Account fields are removed from everything the API returns (design.md §6): the UI never
 * needs them and they identify the user's account. The rules live in the model package so the
 * adapters apply the same ones while parsing.
 */
export {
  containsPrivateValue,
  isIdValue,
  PRIVATE_KEYS,
  redactValues,
  scrubPrivate,
  stripPrivate,
} from '@agent-observer/model';
