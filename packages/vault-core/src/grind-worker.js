// One grinding thread: prepares the filter once per job and tests locktime ranges.
import { parentPort } from 'node:worker_threads';
import { makeFilter, makeWasmFilter } from './grind.js';

let key = null, run = null;
parentPort.on('message', ({ id, key: k, job, start, count }) => {
  try {
    if (k !== key) {
      if (!job) throw new Error('job missing');
      run = (process.env.QINS_GRIND_JS ? null : makeWasmFilter(job)) ?? makeFilter(job); key = k;
    }
    parentPort.postMessage({ id, hits: run(start, count) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
