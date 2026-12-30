// @ts-check
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { copyPoints, parseMoovIndex, parseMkvCues } = require('./container-index');

const { inputs, layout } = workerData;
const [first, tracks, cues] = inputs.map(bytes => Buffer.from(bytes));
if (workerData.copy) {
  parentPort.postMessage(copyPoints(first, layout) || []);
} else {
  const index = tracks ? parseMkvCues(first, tracks, cues, layout) : parseMoovIndex(first, layout);
  const transfer = [index.times, index.demand, index.starts, index.seeks]
    .map(array => array?.buffer)
    .filter(buffer => buffer instanceof ArrayBuffer);
  parentPort.postMessage(index, transfer);
}
