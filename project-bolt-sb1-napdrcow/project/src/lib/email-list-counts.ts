import { supabase } from "@/lib/supabase";

export async function loadEmailListContactCounts(listIds: readonly string[]): Promise<Record<string, number>> {
  const uniqueIds = [...new Set(listIds)];
  const counts: Record<string, number> = {};

  for (let offset = 0; offset < uniqueIds.length; offset += 20) {
    const results = await Promise.all(uniqueIds.slice(offset, offset + 20).map(async (listId) => {
      const { count, error } = await supabase.from("email_list_contacts")
        .select("contact_id", { count: "exact", head: true })
        .eq("list_id", listId);
      return { listId, count, error };
    }));
    const failed = results.find((result) => result.error);
    if (failed?.error) {
      throw new Error(`Could not load contact count for saved list ${failed.listId}: ${failed.error.message}`);
    }
    results.forEach(({ listId, count }) => {
      counts[listId] = count ?? 0;
    });
  }

  return counts;
}
