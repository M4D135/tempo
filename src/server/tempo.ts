// Liaison synchrone côté serveur. Les services conservent leurs transactions et leurs ACL.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Engine extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  prepare(size: number): number;
  run(): number;
  size(): number;
}

let engine: Engine | undefined;

export function tempo<T>(
  command: string,
  input?: unknown,
  ErrorType?: new (code: string, message: string) => Error,
): T {
  if (!engine) {
    const bytes = readFileSync(join(process.cwd(), 'src/generated/tempo.wasm'));
    engine = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as Engine;
  }
  const bytes = Buffer.from(JSON.stringify(input === undefined ? command : { [command]: input }));
  const ptr = engine.prepare(bytes.length);
  new Uint8Array(engine.memory.buffer, ptr, bytes.length).set(bytes);
  const output = engine.run();
  // La mémoire peut avoir grandi pendant le calcul.
  const json = Buffer.from(engine.memory.buffer, output, engine.size()).toString('utf8');
  const result: { Ok: T } | { Err: { code: string; message: string } } = JSON.parse(json);
  if ('Err' in result) {
    const { code, message } = result.Err;
    throw ErrorType ? new ErrorType(code, message) : new Error(message);
  }
  return result.Ok;
}
