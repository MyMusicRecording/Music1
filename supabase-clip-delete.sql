begin;

-- The existing studio_clips owner policy also restricts DELETE to the signed-in owner.
grant delete on public.studio_clips to authenticated;

drop policy if exists "Studio audio delete" on storage.objects;
create policy "Studio audio delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'studio-clips' and (storage.foldername(name))[1] = (select auth.uid())::text);

commit;
