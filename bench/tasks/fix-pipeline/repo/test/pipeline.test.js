import test from "node:test";
import assert from "node:assert/strict";
import { DataPipeline } from "../src/pipeline.js";
import { validateRecord } from "../src/validator.js";

test("validator validates valid and invalid records", () => {
  assert.equal(validateRecord({ id: "rec1", value: 42 }).valid, true);
  assert.equal(validateRecord({ id: "rec2", value: -5 }).valid, false);
  assert.equal(validateRecord({ id: "rec3", value: 10, timestamp: "2026-11-01T00:00:00Z" }).valid, true);
  assert.equal(validateRecord({ id: "rec4", value: 10, timestamp: "not-a-date" }).valid, false);
});

test("pipeline processes and chunks records correctly", () => {
  const pipeline = new DataPipeline({ chunkSize: 2, minValue: 10 });
  const input = [
    { id: "a", value: 10 },
    { id: "b", value: 5 },  // filtered out (< 10)
    { id: "c", value: 25 },
    { id: "d", value: 35 },
  ];
  const res = pipeline.process(input);
  assert.equal(res.total, 4);
  assert.equal(res.accepted, 3);
  assert.equal(res.chunks.length, 2);
  assert.equal(res.chunks[0].length, 2);
  assert.equal(res.chunks[1].length, 1);
  assert.equal(res.chunks[1][0].id, "d");
});

