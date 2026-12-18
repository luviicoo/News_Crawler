'use strict';

/**
 * Chạy `worker` cho từng phần tử với tối đa `concurrency` việc cùng lúc. Mỗi
 * luồng lấy việc tiếp theo ngay khi xong việc của nó, nên một việc chậm (mở
 * trình duyệt, chờ CAPTCHA) không bắt các luồng khác chờ như khi chạy theo lô.
 *
 * `maintenance` (tuỳ chọn): khi `due()` đúng, các luồng ngừng nhận việc mới,
 * chờ mọi việc đang chạy xong rồi gọi `run()` đúng một lần (ví dụ khởi động
 * lại trình duyệt khi không còn tab bài nào mở).
 *
 * @param {Array} items
 * @param {object} options
 * @param {number} options.concurrency
 * @param {(item) => Promise<void>} options.worker  lỗi của worker dừng pool và được ném ra
 * @param {() => boolean} [options.shouldStop]      không nhận thêm việc khi true
 * @param {(item) => boolean} [options.skip]        bỏ qua phần tử, xét lúc lấy việc
 * @param {{due: () => boolean, run: () => Promise<void>}} [options.maintenance]
 */
async function runPool(items, { concurrency, worker, shouldStop = () => false, skip = () => false, maintenance = null }) {
  let index = 0;
  let active = 0;
  let error = null;
  let pass = null;
  let idleWaiters = [];
  const notifyIdle = () => {
    if (active) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const maintain = () => {
    pass = pass || (async () => {
      await new Promise(resolve => { idleWaiters.push(resolve); notifyIdle(); });
      await maintenance.run();
    })().finally(() => { pass = null; });
    return pass;
  };

  async function lane() {
    for (;;) {
      if (pass) await pass;
      else if (maintenance?.due()) await maintain();
      if (error || shouldStop() || index >= items.length) return;
      const item = items[index++];
      if (skip(item)) continue;
      active++;
      try {
        await worker(item);
      } catch (err) {
        error = error || err;
      } finally {
        active--;
        notifyIdle();
      }
    }
  }

  const lanes = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  if (error) throw error;
}

module.exports = { runPool };
