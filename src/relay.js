/**
 * Bidirectional TCP relay with byte accounting, half-close forwarding and idle cleanup.
 * `onFinish` fires exactly once after both sockets have closed (or after a hard error).
 */
export function relaySockets(client, remote, { onTraffic, onFinish, idleTimeoutMs = 300_000 } = {}) {
  let finished = false;
  let error = null;
  let closedCount = 0;
  let idleTimer = null;
  let lastTraffic = Date.now();

  const finish = () => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    client.removeListener('error', fail);
    remote.removeListener('error', fail);
    onFinish?.({ error });
  };

  const closeWhenBothClosed = () => {
    closedCount++;
    if (closedCount >= 2) finish();
  };

  function fail(cause) {
    if (!error) error = cause;
    if (!finished) {
      client.destroy();
      remote.destroy();
    }
  }

  function bumpIdle() {
    lastTraffic = Date.now();
  }

  function armIdle() {
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      if (finished) return;
      const elapsed = Date.now() - lastTraffic;
      if (elapsed >= idleTimeoutMs) {
        fail(new Error('连接空闲超时'));
      } else {
        armIdle();
      }
    }, Math.max(1000, idleTimeoutMs - (Date.now() - lastTraffic)));
    idleTimer.unref?.();
  }

  client.on('data', (chunk) => {
    bumpIdle();
    onTraffic?.(chunk.length, 0);
    if (!remote.write(chunk)) client.pause();
  });
  remote.on('drain', () => {
    if (!client.destroyed) client.resume();
  });
  remote.on('data', (chunk) => {
    bumpIdle();
    onTraffic?.(0, chunk.length);
    if (!client.write(chunk)) remote.pause();
  });
  client.on('drain', () => {
    if (!remote.destroyed) remote.resume();
  });

  client.on('end', () => {
    if (!remote.destroyed) remote.end();
  });
  remote.on('end', () => {
    if (!client.destroyed) client.end();
  });
  client.on('error', fail);
  remote.on('error', fail);
  client.on('close', () => {
    if (!remote.destroyed) remote.end();
    closeWhenBothClosed();
  });
  remote.on('close', () => {
    if (!client.destroyed) client.end();
    closeWhenBothClosed();
  });

  armIdle();
  client.resume();
  remote.resume();
}
