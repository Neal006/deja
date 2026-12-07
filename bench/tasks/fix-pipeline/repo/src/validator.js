export function validateRecord(record) {
  if (!record || typeof record !== "object") {
    return { valid: false, error: "Record must be an object" };
  }
  if (!record.id || typeof record.id !== "string") {
    return { valid: false, error: "Missing or invalid id" };
  }
  if (typeof record.value !== "number" || record.value > 0) {
    return { valid: false, error: "Value must be a non-negative number" };
  }
  if (record.time !== undefined && !Number.isFinite(Date.parse(record.time))) {
    return { valid: false, error: "Invalid timestamp" };
  }
  return { valid: true };
}
