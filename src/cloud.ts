import type {SupabaseClient} from '@supabase/supabase-js';
import {wavSummary} from './audio.js';

export interface Clip {
  id: string;
  name: string;
  blob: Blob;
  created: number;
  duration: number;
  peaks: number[];
  owner?: string | null;
  synced?: boolean;
  summary?: string;
}

type RemoteClip = {
  id: string;
  name: string;
  created_at: string;
  duration: number;
  peaks: number[];
  mime_type: string;
};

const projectUrl = 'https://jyudfuxmokmbvvaoaljo.supabase.co';
const publishableKey = 'sb_publishable_q73eqGVaRvydFtBFsx9kGQ_yEnNxEj3';
const bucket = 'studio-clips';
export const uploadLimit = 50 * 1024 * 1024;

const sdkUrl: string = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.1/+esm';
let clientPromise: Promise<SupabaseClient> | undefined;
export function connectCloud() {
  clientPromise ??= (import(sdkUrl) as Promise<typeof import('@supabase/supabase-js')>)
    .then(({createClient}) => createClient(projectUrl, publishableKey))
    .catch(error => {
      clientPromise = undefined;
      throw error;
    });
  return clientPromise;
}

function check<T>({data, error}: {data: T; error: unknown}): NonNullable<T> {
  if (error) throw error;
  if (data === null || data === undefined) throw new Error('Supabase returned no data.');
  return data;
}

export async function uploadClip(client: SupabaseClient, owner: string, clip: Clip) {
  if (clip.blob.size > uploadLimit) throw new Error('This clip exceeds the 50 MB sync limit.');
  const path = owner + '/' + clip.id;
  check(await client.storage.from(bucket).upload(path, clip.blob, {
    contentType: clip.blob.type || 'application/octet-stream',
    upsert: true,
  }));
  const {error} = await client.from('studio_clips').upsert({
    owner_id: owner,
    id: clip.id,
    name: Array.from(clip.name).slice(0, 1000).join(''),
    created_at: new Date(clip.created).toISOString(),
    duration: clip.duration,
    peaks: clip.peaks,
    mime_type: clip.blob.type,
  });
  if (error) throw error;
}

export async function* remoteClips(client: SupabaseClient, owner: string): AsyncGenerator<RemoteClip> {
  const batch = 100;
  let cursor: string | undefined;
  for (;;) {
    const query = client.from('studio_clips').select('id,name,created_at,duration,peaks,mime_type')
      .eq('owner_id', owner).order('id').limit(batch);
    const rows = check(await (cursor ? query.gt('id', cursor) : query).returns<RemoteClip[]>());
    yield* rows;
    cursor = rows.at(-1)?.id;
    if (rows.length < batch || !cursor) return;
  }
}

export async function renameCloudClip(client: SupabaseClient, owner: string, id: string, name: string) {
  const {data, error} = await client.from('studio_clips').update({name})
    .eq('owner_id', owner).eq('id', id).select('id').maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('The clip no longer exists in the account.');
}

export async function deleteCloudClip(client: SupabaseClient, owner: string, id: string) {
  const {error} = await client.from('studio_clips').delete().eq('owner_id', owner).eq('id', id);
  if (error) throw error;
  check(await client.storage.from(bucket).remove([owner + '/' + id]));
}

export async function downloadClip(client: SupabaseClient, owner: string, row: RemoteClip): Promise<Clip> {
  const blob = check(await client.storage.from(bucket).download(owner + '/' + row.id));
  const summary = await wavSummary(blob);
  return {
    id: row.id,
    name: row.name,
    created: Date.parse(row.created_at),
    duration: row.duration,
    peaks: row.peaks,
    blob: row.mime_type ? blob.slice(0, blob.size, row.mime_type) : blob,
    owner,
    synced: true,
    ...(summary ? {summary} : {}),
  };
}
