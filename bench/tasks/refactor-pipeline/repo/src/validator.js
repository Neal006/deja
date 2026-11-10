export function validateRecord(record) {
  if (!record || typeof record !== "object") {
    return { valid: false, error: "Record must be an object" };
  }
  if (!record.id || typeof record.id !== "string") {
    return { valid: false, error: "Missing or invalid id" };
  }
  // BUG: value check inverted (< 0 should fail, but > 0 fails)
  if (typeof record.value !== "number" || record.value > 0) {
    return { valid: false, error: "Value must be a non-negative number" };
  }
  // BUG: checks time instead of timestamp
  if (record.time !== undefined && !Number.isFinite(Date.parse(record.time))) {
    return { valid: false, error: "Invalid timestamp" };
  }
  return { valid: true };
}
