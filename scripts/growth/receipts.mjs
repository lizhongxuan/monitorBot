// A native READY response may beat the last usage chunk by a few milliseconds.
// Release the recorded turn only after every relay request has completed or timed out.
export function exchange(prompt) {
  const receipts = [];
  const records = [];
  return {
    prompt,
    records,
    begin(record) {
      const { promise, resolve } = Promise.withResolvers();
      receipts.push(promise);
      records.push(record);
      return resolve;
    },
    async settled() {
      for (const closed of receipts) await closed;
      return records.at(-1);
    },
  };
}
