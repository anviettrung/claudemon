import { type LibraryStore, nextStamp } from './library.ts';

const error = (message: string, status = 400) => Response.json({ error: message }, { status });

export function documents(store: LibraryStore) {
  return {
    list() {
      const items = Object.values(store.lib.documents ?? {}).filter(d => !d.deleted)
        .sort((a,b) => b.updatedAt - a.updatedAt).map(({sha, ...data}) => data);
      return Response.json(items, { headers: { 'cache-control': 'no-store' } });
    },
    async read(id: string) {
      const doc = store.lib.documents?.[id];
      if (!doc?.sha || doc.deleted) return error('Không tìm thấy tài liệu', 404);
      const bytes = await store.readImage(doc.sha);
      if (!bytes) return error('Chưa đồng bộ xong nội dung', 503);
      // Never serve uploaded markup as an executable page on the agent origin.
      return new Response(new TextDecoder().decode(bytes), {headers:{
        'content-type':'text/plain; charset=utf-8','x-content-type-options':'nosniff',
        'content-security-policy':"sandbox; default-src 'none'",'cache-control':'private, no-store',
      }});
    },
    async save(req: Request) {
      const form = await req.formData();
      const id = String(form.get('id') || crypto.randomUUID());
      if (!/^[0-9a-f-]{36}$/.test(id)) return error('Mã không hợp lệ');
      const old = store.lib.documents?.[id];
      if (form.has('id') && (!old || old.deleted)) return error('Không tìm thấy tài liệu', 404);
      const title = String(form.get('title') || '').trim().slice(0,160);
      const tags = String(form.get('tags') || '').trim().slice(0,240);
      const file = form.get('file');
      const deleted = form.get('remove') === '1';
      if (deleted && !old) return error('Không có tài liệu để gỡ');
      let sha = old?.sha;
      if (!deleted) {
        if (!title) return error('Cần tiêu đề');
        if (file instanceof File && file.name) {
          if (!/\.html?$/i.test(file.name) || !file.size || file.size > 25*1024*1024)
            return error('Chọn file HTML có nội dung, tối đa 25 MB');
          sha = await store.storeImage(new Uint8Array(await file.arrayBuffer()));
        }
        if (!sha) return error('Thiếu file HTML');
      }
      await store.update(lib => {
        lib.documents ??= {};
        lib.documents[id] = { id, title, tags, sha: deleted ? '' : sha!, deleted, updatedAt: nextStamp(old?.updatedAt) };
      });
      return Response.json({id});
    }
  };
}
