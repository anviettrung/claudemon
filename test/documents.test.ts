import { expect, test } from 'bun:test';
import { documents } from '../src/documents.ts';
import { emptyLibrary, mergeLibrary, type LibraryStore } from '../src/library.ts';

test('uploaded HTML stays inert on the agent origin, edits keep links', async () => {
  const lib = emptyLibrary();
  let bytes: Uint8Array;
  const docs = documents({
    lib,
    update: async (change: (data: typeof lib) => void) => change(lib),
    storeImage: async (data: Uint8Array) => { bytes = data; return 'a'.repeat(40); },
    readImage: async () => bytes,
  } as unknown as LibraryStore);
  const save = (props: Record<string,string>, name?: string) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(props)) form.set(key,value);
    if (name) form.set('file', new File(['<script>example()</script>'], name));
    return docs.save(new Request('http://localhost/api/documents',{method:'POST',body:form}));
  };
  expect((await save({title:'Demo'},'bad.png')).status).toBe(400);
  const {id} = await (await save({title:'Demo'},'demo.html')).json() as {id:string};
  const original = structuredClone(lib);
  await save({id,title:'Edited',tags:'fx'});
  expect(mergeLibrary(original,lib).documents?.[id].title).toBe('Edited');
  const res = await docs.read(id);
  expect(res.headers.get('content-type')).toContain('text/plain');
  expect(await res.text()).toContain('example()');
  await save({id,remove:'1'});
  expect((await docs.read(id)).status).toBe(404);
  expect(mergeLibrary(lib,original).documents?.[id].deleted).toBe(true);
});