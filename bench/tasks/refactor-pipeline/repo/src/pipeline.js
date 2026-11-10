import { chunkStage, filterStage, transformStage } from "./stages.js";

export class DataPipeline {
  constructor(options = {}) {
    this.options = options;
  }

  process(records) {
    if (!Array.isArray(records)) {
      throw new TypeError("Records must be an array");
    }
    const filtered = filterStage(records, this.options);
    const transformed = transformStage(filtered);
    const chunks = chunkStage(transformed, this.options.chunkSize ?? 5);

    return {
      total: records.length,
      accepted: transformed.length,
      chunks,
    };
  }
}

