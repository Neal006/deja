import { validateRecord } from "./validator.js";

export function filterStage(records, options = {}) {
  const minVal = options.minValue ?? 0;
  return records.filter((r) => {
    const v = validateRecord(r);
    // BUG: drops valid records because it checks !v.valid
    return v.valid && r.value >= minVal;
  });
}

export function transformStage(records) {
  return records.map((r) => ({
    id: r.id,
    value: Math.round(r.value * 100) / 100,
    normalized: r.value > 0 ? (r.value / 100).toFixed(2) : "0.00",
    processedAt: new Date().toISOString(),
  }));
}

export function chunkStage(records, chunkSize = 10) {
  const chunks = [];
  // BUG: infinite loop if i isn't incremented by chunkSize properly
  for (let i = 0; i < records.length; i += chunkSize) {
    chunks.push(records.slice(i, i + chunkSize));
  }
  return chunks;
}

