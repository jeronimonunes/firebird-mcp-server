import type { Database, Transaction } from "@jeronimonunes/firebirdsql";
import { settleQuery } from "./query-result";

const ISC_TPB_VERSION3 = 3;
const ISC_TPB_READ = 8;
const ISC_TPB_WAIT = 6;
const ISC_TPB_CONCURRENCY = 2;

// The library's own read-only isolation makes reads wait for uncommitted writes; a snapshot does not.
const READ_ONLY_SNAPSHOT = [ISC_TPB_VERSION3, ISC_TPB_READ, ISC_TPB_WAIT, ISC_TPB_CONCURRENCY];

const COMMENTS_AND_QUOTED_TEXT = /\/\*[\s\S]*?\*\/|--[^\r\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"/g;

function replaceCommentsAndQuotedText(sql: string): string {
  return sql.replace(COMMENTS_AND_QUOTED_TEXT, (match) => (/^['"]/.test(match) ? " QUOTED " : " "));
}

// Generators are outside transaction control, so even a read-only transaction can advance them.
function advancesGenerator(sqlWithoutQuotedText: string): boolean {
  const withoutGeneratorReads = sqlWithoutQuotedText.replace(/\bGEN_ID\s*\([^(),]*,\s*0\s*\)/gi, " ");
  return /\bGEN_ID\s*\(|\bNEXT\s+VALUE\s+FOR\b/i.test(withoutGeneratorReads);
}

export function assertReadOnlySql(sql: string): void {
  const bareSql = replaceCommentsAndQuotedText(sql);
  if (!/^\s*(SELECT|WITH)\b/i.test(bareSql)) {
    throw new Error("Read-only mode: only SELECT and WITH queries are allowed.");
  }
  if (advancesGenerator(bareSql)) {
    throw new Error("Read-only mode: advancing generators is not allowed. Use GEN_ID(name, 0) to read the current value.");
  }
}

export async function queryInReadOnlyTransaction(database: Database, sql: string): Promise<unknown> {
  const transaction = await new Promise<Transaction>((resolve, reject) => {
    database.startTransaction(READ_ONLY_SNAPSHOT, (err, started) => (err ? reject(err) : resolve(started!)));
  });
  try {
    return await new Promise((resolve, reject) => {
      transaction.query(sql, settleQuery(resolve, reject));
    });
  } finally {
    await new Promise<void>((resolve) => transaction.rollback(() => resolve()));
  }
}
