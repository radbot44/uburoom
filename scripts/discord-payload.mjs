// Activity RPC uses JSON values. Bound work across the entire message,
// including repeated references and sparse arrays from structured cloning.
export function withinDiscordLimits(payload) {
  let remaining = 8192;
  let text = 1024 * 1024;
  function visit(value, depth) {
    if (--remaining < 0 || depth > 32) return false;
    if (typeof value === 'string') return (text -= value.length) >= 0;
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return true;
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) {
      if (value.length > 1024 || value.length > remaining) return false;
      for (const item of value) if (!visit(item, depth + 1)) return false;
    } else {
      if (Object.getPrototypeOf(value) !== Object.prototype) return false;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if ((text -= key.length) < 0 || !visit(value[key], depth + 1)) return false;
      }
    }
    return true;
  }
  return visit(payload, 0);
}
