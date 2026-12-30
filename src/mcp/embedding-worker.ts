/** Optional CPU-only encoder. This worker has no network or MCP client. */
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const root: string = workerData.root;
const require = createRequire(import.meta.url);
const ort = require(join(root,'node_modules','onnxruntime-node'));
const {Tokenizer} = require(join(root,'node_modules','@huggingface','tokenizers'));
const json = (file:string) => JSON.parse(readFileSync(join(root,file),'utf8'));
const tokenizer = new Tokenizer(json('tokenizer.json'),json('tokenizer_config.json'));
const session = await ort.InferenceSession.create(join(root,'model_int8.onnx'), {
  executionProviders:['cpu'], intraOpNumThreads:2, interOpNumThreads:1,
});

// Compare two short intent descriptions symmetrically. Encode one at a time
// so dynamic quantization never depends on a neighboring tool or catalog order.
async function encode(text:string):Promise<Float32Array> {
  const tokens:number[] = tokenizer.encode('query: ' + text).ids;
  const ids = tokens.length > 96 ? [...tokens.slice(0,95),tokens.at(-1)!] : tokens;
  const shape = [1,ids.length];
  const {last_hidden_state:output} = await session.run({
    input_ids:new ort.Tensor('int64',BigInt64Array.from(ids,BigInt),shape),
    attention_mask:new ort.Tensor('int64',new BigInt64Array(ids.length).fill(1n),shape),
    token_type_ids:new ort.Tensor('int64',new BigInt64Array(ids.length),shape),
  });
  const dim = output.dims[2];
  const pooled = new Float32Array(dim);
  // L2 normalization cancels the mean divisor.
  for (let j=0; j<ids.length; j++) {
    for (let k=0; k<dim; k++) pooled[k] += output.data[j*dim+k];
  }
  const length = Math.hypot(...pooled);
  if (!length || !Number.isFinite(length)) throw Error('Invalid embedding');
  return pooled.map(x => x/length);
}

// Only document vectors are reused, never user text, rankings or grants.
const vectors = new Map<string,Float32Array>();
async function rank(passages:string[], query?:string) {
  const documents:Float32Array[] = [];
  for (const text of passages) {
    const key = createHash('sha256').update(text).digest('hex');
    const embedding = vectors.get(key) ?? await encode(text);
    documents.push(embedding);
    vectors.delete(key);
    vectors.set(key,embedding);
    if (vectors.size > 4096) vectors.delete(vectors.keys().next().value!);
  }
  if (!query) return [];
  const q = await encode(query);
  return documents.map(doc => doc.reduce((sum,x,i) => sum + x*q[i],0));
}

let queue = Promise.resolve();
parentPort!.on('message', ({id,passages,query}) => {
  queue = queue.then(async () => {
    const scores = await rank(passages,query);
    parentPort!.postMessage({id,scores});
  });
});
