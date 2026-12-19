import type { QueryCallback } from "@jeronimonunes/firebirdsql";

// firebirdsql delivers statement execution errors as the result instead of as the callback error.
export function settleQuery(resolve: (result: unknown) => void, reject: (error: Error) => void): QueryCallback<any> {
  return (err, result) => {
    if (err) reject(err);
    else if (result instanceof Error) reject(result);
    else resolve(result);
  };
}
