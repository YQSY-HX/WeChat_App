const { parentPort, workerData } = require('node:worker_threads');
const { Repository } = require('../../server/repository');
const { Store } = require('../../server/domain');
const { gate, file, now, request } = workerData;
const repo = new Repository(file);
let result;
try {
  const store = new Store(repo, () => request.at ?? now);
  if (Atomics.add(gate, 0, 1) === 0) {
    if (Atomics.wait(gate, 0, 1, 10000) === 'timed-out') throw new Error('等待第二个连接超时');
  } else Atomics.notify(gate, 0);
  if (request.sweep) {
    store.sweep();
    result = { swept: true };
  } else if (request.cancel)
    result = { status: store.action(request.actor, request.cancel, 'cancel').status };
  else result = { id: store.create(request.actor, request.body).id };
} catch (e) {
  if (!e.status) throw e;
  result = { error: e.code, message: e.message };
} finally {
  repo.close();
}
parentPort.postMessage(result);
