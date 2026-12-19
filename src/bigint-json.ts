// firebirdsql gives BIGINT values as bigint, which JSON.stringify does not accept on its own.

declare global {
  interface BigInt {
    toJSON(): string;
  }
}

BigInt.prototype.toJSON = function () {
  return this.toString();
};

export {};
