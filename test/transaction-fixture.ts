/** Sequential mock support only; concurrency is tested against real PostgreSQL. */
export function attachTransactionFixture(database: object): void {
  Object.assign(database, {
    $transaction: async (work: (tx: object) => Promise<unknown>) => work(database),
    $executeRaw: async () => 0,
  });
}
