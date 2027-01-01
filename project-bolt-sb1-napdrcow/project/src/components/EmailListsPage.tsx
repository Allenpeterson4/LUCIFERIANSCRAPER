import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { CalendarDays, Check, ChevronDown, ChevronUp, Download, Edit2, Filter, FolderPlus, Layers3, Loader2, Mail, MessageSquare, Plus, Printer, Search, Send, Trash2, Users, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { loadEmailListContactCounts } from "@/lib/email-list-counts";
import { useAuth } from "@/lib/auth";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import type { ScrapeCampaignBatch, ScrapingRun } from "@/lib/types";
import { formatDateTime } from "@/lib/format-date-time";

interface Contact {
  id: string;
  email: string;
  domain: string | null;
  first_seen_at: string;
  last_seen_at: string;
  last_sent_at: string | null;
  suppressed_at: string | null;
  replied_at: string | null;
  source_run_id: string | null;
}

interface EmailList {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}

interface ReminderTemplate {
  id: string;
  subject: string;
  body: string;
  format: string;
  updated_at: string;
}

interface EmailListsSnapshot {
  version: 1;
  userId: string;
  contacts: Contact[];
  lists: EmailList[];
  runs: ScrapingRun[];
  listContactCounts: Record<string, number>;
  batchContacts: Record<string, Contact[]>;
  listContacts: Record<string, Contact[]>;
  section: EmailListSection;
  batchListAssignments: Record<string, string>;
  total: number;
  uniqueTotal: number;
  page: number;
  search: string;
  domainFilter: string;
  fromDate: string;
  toDate: string;
  sort: "email" | "newest" | "oldest";
}

type EmailListSection = "batches" | "all" | "lists";

interface EmailListsPageProps {
  onSendCampaign: (batch: ScrapeCampaignBatch) => void;
  onSendReminder: (batch: ScrapeCampaignBatch) => void;
}

const PAGE_SIZE = 50;
const DATA_PAGE_SIZE = 1000;
const EMAIL_LISTS_CACHE_VERSION = 1;

function emailListsStorageKey(userId: string) {
  return `netvantage-email-lists-v${EMAIL_LISTS_CACHE_VERSION}:${userId}`;
}

function batchListAssignmentsStorageKey(userId: string) {
  return `netvantage-batch-list-assignments-v1:${userId}`;
}

function readBatchListAssignments(userId: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(batchListAssignmentsStorageKey(userId)) ?? "{}");
    if (!isRecord(value)) return {};
    const assignments: Record<string, string> = {};
    Object.entries(value).forEach(([runId, listId]) => {
      if (runId.length > 0 && typeof listId === "string" && listId.length > 0) assignments[runId] = listId;
    });
    return assignments;
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContact(value: unknown, userId: string): value is Contact {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    typeof value.email === "string" &&
    (typeof value.domain === "string" || value.domain === null) &&
    typeof value.first_seen_at === "string" &&
    typeof value.last_seen_at === "string" &&
    (typeof value.last_sent_at === "string" || value.last_sent_at === null) &&
    (typeof value.suppressed_at === "string" || value.suppressed_at === null) &&
    (typeof value.replied_at === "string" || value.replied_at === null) &&
    (typeof value.source_run_id === "string" || value.source_run_id === null) &&
    userId.length > 0;
}

function isEmailList(value: unknown): value is EmailList {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    typeof value.name === "string" &&
    (typeof value.description === "string" || value.description === null) &&
    typeof value.created_at === "string";
}

function isScrapingRun(value: unknown, userId: string): value is ScrapingRun {
  if (!isRecord(value)) return false;
  return value.user_id === userId &&
    typeof value.id === "string" &&
    typeof value.domain === "string" &&
    typeof value.is_bulk === "boolean" &&
    typeof value.status === "string" &&
    typeof value.total_emails === "number" &&
    typeof value.created_at === "string" &&
    (value.source_type === "website" || value.source_type === "maps") &&
    (typeof value.source_query === "string" || value.source_query === null) &&
    typeof value.batch_label === "string";
}

function readEmailListsSnapshot(userId: string): { snapshot: EmailListsSnapshot | null; error: string | null } {
  try {
    const raw = window.localStorage.getItem(emailListsStorageKey(userId));
    if (!raw) return { snapshot: null, error: null };
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== EMAIL_LISTS_CACHE_VERSION ||
      value.userId !== userId ||
      !Array.isArray(value.contacts) ||
      !value.contacts.every((contact) => isContact(contact, userId)) ||
      !Array.isArray(value.lists) ||
      !value.lists.every(isEmailList) ||
      !Array.isArray(value.runs) ||
      !value.runs.every((run) => isScrapingRun(run, userId)) ||
      !isRecord(value.listContactCounts) ||
      !isRecord(value.batchContacts) ||
      !isRecord(value.listContacts) ||
      !isRecord(value.batchListAssignments) ||
      !["batches", "all", "lists"].includes(String(value.section)) ||
      typeof value.total !== "number" ||
      typeof value.uniqueTotal !== "number" ||
      typeof value.page !== "number" ||
      typeof value.search !== "string" ||
      typeof value.domainFilter !== "string" ||
      typeof value.fromDate !== "string" ||
      typeof value.toDate !== "string" ||
      !["email", "newest", "oldest"].includes(String(value.sort))
    ) return { snapshot: null, error: "Saved Email Lists data was invalid and will be refreshed." };

    const lists = value.lists as EmailList[];
    const runIds = new Set((value.runs as ScrapingRun[]).map((run) => run.id));
    const listIds = new Set(lists.map((list) => list.id));
    const validContactMap = (input: Record<string, unknown>, keys: Set<string>) =>
      Object.fromEntries(Object.entries(input).filter(([key, rows]) =>
        keys.has(key) && Array.isArray(rows) && rows.every((contact) => isContact(contact, userId)),
      )) as Record<string, Contact[]>;
    const batchListAssignments = Object.fromEntries(Object.entries(value.batchListAssignments).filter(([runId, listId]) =>
      runIds.has(runId) && typeof listId === "string" && listIds.has(listId),
    ));
    const listContactCounts = Object.fromEntries(Object.entries(value.listContactCounts).filter(([listId, count]) =>
      listIds.has(listId) && typeof count === "number",
    )) as Record<string, number>;

    return {
      snapshot: {
        version: EMAIL_LISTS_CACHE_VERSION,
        userId,
        contacts: value.contacts as Contact[],
        lists,
        runs: value.runs as ScrapingRun[],
        listContactCounts,
        batchContacts: validContactMap(value.batchContacts, runIds),
        listContacts: validContactMap(value.listContacts, listIds),
        section: value.section as EmailListSection,
        batchListAssignments: {
          ...batchListAssignments,
          ...readBatchListAssignments(userId),
        } as Record<string, string>,
        total: value.total,
        uniqueTotal: value.uniqueTotal,
        page: value.page,
        search: value.search,
        domainFilter: value.domainFilter,
        fromDate: value.fromDate,
        toDate: value.toDate,
        sort: value.sort as EmailListsSnapshot["sort"],
      },
      error: null,
    };
  } catch (error) {
    return {
      snapshot: null,
      error: error instanceof Error ? `Could not restore Email Lists: ${error.message}` : "Could not restore Email Lists.",
    };
  }
}

function isReminderTemplate(value: unknown): value is ReminderTemplate {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    typeof value.subject === "string" &&
    typeof value.body === "string" &&
    typeof value.format === "string" &&
    typeof value.updated_at === "string";
}

function escapeCsv(value: string) {
  return `"${value.replace(/"/g, '""')}"`;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

export function EmailListsPage({ onSendCampaign, onSendReminder }: EmailListsPageProps) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const initialSnapshotRead = useMemo(
    () => userId ? readEmailListsSnapshot(userId) : { snapshot: null, error: null },
    [userId],
  );
  const initialSnapshot = initialSnapshotRead.snapshot;
  const [contacts, setContacts] = useState<Contact[]>(initialSnapshot?.contacts ?? []);
  const [lists, setLists] = useState<EmailList[]>(initialSnapshot?.lists ?? []);
  const [runs, setRuns] = useState<ScrapingRun[]>(initialSnapshot?.runs ?? []);
  const [listContactCounts, setListContactCounts] = useState<Record<string, number>>(initialSnapshot?.listContactCounts ?? {});
  const [batchContacts, setBatchContacts] = useState<Record<string, Contact[]>>(initialSnapshot?.batchContacts ?? {});
  const [expandedBatches, setExpandedBatches] = useState<Set<string>>(new Set());
  const [expandedLists, setExpandedLists] = useState<Set<string>>(new Set());
  const [listContacts, setListContacts] = useState<Record<string, Contact[]>>(initialSnapshot?.listContacts ?? {});
  const [loadingBatches, setLoadingBatches] = useState<Set<string>>(new Set());
  const [loadingLists, setLoadingLists] = useState<Set<string>>(new Set());
  const [section, setSection] = useState<EmailListSection>(initialSnapshot?.section ?? "batches");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(!initialSnapshot);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState(initialSnapshot?.search ?? "");
  const [domainFilter, setDomainFilter] = useState(initialSnapshot?.domainFilter ?? "");
  const [fromDate, setFromDate] = useState(initialSnapshot?.fromDate ?? "");
  const [toDate, setToDate] = useState(initialSnapshot?.toDate ?? "");
  const [sort, setSort] = useState<"email" | "newest" | "oldest">(initialSnapshot?.sort ?? "newest");
  const [page, setPage] = useState(initialSnapshot?.page ?? 0);
  const [total, setTotal] = useState(initialSnapshot?.total ?? 0);
  const [uniqueTotal, setUniqueTotal] = useState(initialSnapshot?.uniqueTotal ?? 0);
  const [newListName, setNewListName] = useState("");
  const [newListCategory, setNewListCategory] = useState("General");
  const [targetList, setTargetList] = useState("");
  const [notice, setNotice] = useState("");
  const [manualEmails, setManualEmails] = useState("");
  const [manualListEmails, setManualListEmails] = useState("");
  const [addingEmailsToListId, setAddingEmailsToListId] = useState<string | null>(null);
  const [listAddSource, setListAddSource] = useState("");
  const [listAddSourceContacts, setListAddSourceContacts] = useState<Contact[]>([]);
  const [listAddSelected, setListAddSelected] = useState<Set<string>>(new Set());
  const [listAddSearch, setListAddSearch] = useState("");
  const [listAddSelectionCount, setListAddSelectionCount] = useState("");
  const [listAddSourceLoading, setListAddSourceLoading] = useState(false);
  const [editingListId, setEditingListId] = useState<string | null>(null);
  const [editingListName, setEditingListName] = useState("");
  const [editingListCategory, setEditingListCategory] = useState("");
  const [openingAction, setOpeningAction] = useState<string | null>(null);
  const [batchListAssignments, setBatchListAssignments] = useState<Record<string, string>>(initialSnapshot?.batchListAssignments ?? {});
  const [snapshotReadError, setSnapshotReadError] = useState(initialSnapshotRead.error);
  const [snapshotOwnerId, setSnapshotOwnerId] = useState(userId);
  const [reminderTemplates, setReminderTemplates] = useState<ReminderTemplate[]>([]);
  const [assignmentRun, setAssignmentRun] = useState<ScrapingRun | null>(null);
  const [assignmentListId, setAssignmentListId] = useState("");
  const [assignmentNewListName, setAssignmentNewListName] = useState("");
  const [assignmentNewListCategory, setAssignmentNewListCategory] = useState("General");
  const [assignmentCreatesList, setAssignmentCreatesList] = useState(false);
  const [reminderRun, setReminderRun] = useState<ScrapingRun | null>(null);
  const [reminderAudience, setReminderAudience] = useState("batch");
  const [reminderTemplateId, setReminderTemplateId] = useState("");
  const [reminderTemplateSearch, setReminderTemplateSearch] = useState("");
  const [reminderSubject, setReminderSubject] = useState("");
  const [reminderBody, setReminderBody] = useState("");
  const [savingReminderTemplate, setSavingReminderTemplate] = useState(false);

  const makeQuery = useCallback((sourceRunId?: string) => {
    let query = supabase.from("email_contacts").select(
      "id,email,domain,first_seen_at,last_seen_at,last_sent_at,suppressed_at,replied_at,source_run_id",
      { count: "exact" }
    );
    if (search.trim()) query = query.or(`email.ilike.%${search.trim()}%,domain.ilike.%${search.trim()}%`);
    if (domainFilter.trim()) query = query.eq("domain", domainFilter.trim().toLowerCase());
    if (fromDate) query = query.gte("last_seen_at", new Date(`${fromDate}T00:00:00`).toISOString());
    if (toDate) query = query.lte("last_seen_at", new Date(`${toDate}T23:59:59.999`).toISOString());
    if (sourceRunId) query = query.eq("source_run_id", sourceRunId);
    if (sort === "email") query = query.order("email", { ascending: true });
    else query = query.order("last_seen_at", { ascending: sort === "oldest" });
    return query;
  }, [search, domainFilter, fromDate, toDate, sort]);

  const loadLists = useCallback(async () => {
    const { data, error: listError } = await supabase.from("email_lists").select("id,name,description,created_at").order("name");
    if (listError) {
      setError(listError.message);
      return;
    }
    const nextLists = (data as EmailList[]) ?? [];
    setLists(nextLists);
    setListContactCounts({});

    try {
      setListContactCounts(await loadEmailListContactCounts(nextLists.map((list) => list.id)));
    } catch (countError) {
      setError(countError instanceof Error ? countError.message : "Could not load saved-list contact counts.");
    }
  }, []);

  const loadRuns = useCallback(async () => {
    const nextRuns: ScrapingRun[] = [];
    for (let offset = 0; ; offset += DATA_PAGE_SIZE) {
      const { data, error: runsError } = await supabase.from("scraping_runs")
        .select("id,user_id,domain,is_bulk,status,total_emails,created_at,source_type,source_query,batch_label")
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + DATA_PAGE_SIZE - 1);
      if (runsError) {
        setError(runsError.message);
        return;
      }
      const pageRows = (data as ScrapingRun[]) ?? [];
      nextRuns.push(...pageRows);
      if (pageRows.length < DATA_PAGE_SIZE) break;
    }
    const contactCounts: Record<string, number> = {};
    for (let offset = 0; offset < nextRuns.length; offset += 20) {
      const countResults = await Promise.all(nextRuns.slice(offset, offset + 20).map(async (run) => {
        const { count, error: countError } = await supabase.from("email_contacts")
          .select("id", { count: "exact", head: true })
          .eq("source_run_id", run.id);
        return { runId: run.id, count: count ?? 0, error: countError };
      }));
      const failedCount = countResults.find((result) => result.error);
      if (failedCount?.error) {
        setError(`Could not load exact batch contact counts: ${failedCount.error.message}`);
        return;
      }
      countResults.forEach(({ runId, count }) => { contactCounts[runId] = count; });
    }
    const visibleRuns = nextRuns.filter((run) => (contactCounts[run.id] ?? 0) > 0 || run.status === "queued" || run.status === "running");
    setRuns(visibleRuns.map((run) => ({ ...run, total_emails: contactCounts[run.id] ?? 0 })));
  }, []);

  const loadContacts = useCallback(async () => {
    setLoading(true);
    setError("");
    const [filteredResult, uniqueResult] = await Promise.all([
      makeQuery().range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1),
      supabase.from("email_contacts").select("id", { count: "exact", head: true }),
    ]);
    if (filteredResult.error || uniqueResult.error) setError(filteredResult.error?.message ?? uniqueResult.error?.message ?? "Could not load contacts.");
    setContacts((filteredResult.data as Contact[]) ?? []);
    setTotal(filteredResult.count ?? 0);
    setUniqueTotal(uniqueResult.count ?? 0);
    setLoading(false);
  }, [page, makeQuery]);

  const fetchBatchContacts = useCallback(async (runId: string) => {
    const rows: Contact[] = [];
    for (let offset = 0; ; offset += DATA_PAGE_SIZE) {
      const { data, error: batchError } = await supabase.from("email_contacts")
        .select("id,email,domain,first_seen_at,last_seen_at,last_sent_at,suppressed_at,replied_at,source_run_id")
        .eq("source_run_id", runId)
        .order("last_seen_at", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + DATA_PAGE_SIZE - 1);
      if (batchError) throw batchError;
      const pageRows = (data as Contact[]) ?? [];
      rows.push(...pageRows);
      if (pageRows.length < DATA_PAGE_SIZE) break;
    }
    return rows;
  }, []);

  const loadBatchContacts = useCallback(async (runId: string) => {
    setLoadingBatches((current) => new Set(current).add(runId));
    try {
      const rows = await fetchBatchContacts(runId);
      setBatchContacts((current) => ({ ...current, [runId]: rows }));
    } catch (batchError) {
      setError(batchError instanceof Error ? batchError.message : "Could not load this scrape batch.");
    } finally {
      setLoadingBatches((current) => {
        const next = new Set(current);
        next.delete(runId);
        return next;
      });
    }
  }, [fetchBatchContacts]);

  const fetchRunEmails = async (runId: string, remindersOnly = false) => {
    const emails: string[] = [];
    for (let offset = 0; ; offset += DATA_PAGE_SIZE) {
      let query = supabase.from("email_contacts")
        .select("email")
        .eq("source_run_id", runId);
      if (remindersOnly) {
        query = query.not("last_sent_at", "is", null).is("replied_at", null).is("suppressed_at", null);
      }
      const { data, error: queryError } = await query.order("email").range(offset, offset + DATA_PAGE_SIZE - 1);
      if (queryError) throw queryError;
      const pageRows = data ?? [];
      emails.push(...pageRows.map((contact) => contact.email));
      if (pageRows.length < DATA_PAGE_SIZE) break;
    }
    return [...new Set(emails)];
  };

  const fetchListContacts = async (listId: string) => {
    const contactIds: string[] = [];
    for (let offset = 0; ; offset += DATA_PAGE_SIZE) {
      const { data, error: relationError } = await supabase.from("email_list_contacts")
        .select("contact_id")
        .eq("list_id", listId)
        .order("contact_id")
        .range(offset, offset + DATA_PAGE_SIZE - 1);
      if (relationError) throw relationError;
      const pageRows = data ?? [];
      contactIds.push(...pageRows.map((row) => row.contact_id));
      if (pageRows.length < DATA_PAGE_SIZE) break;
    }

    const rows: Contact[] = [];
    for (let offset = 0; offset < contactIds.length; offset += 200) {
      const { data, error: contactsError } = await supabase.from("email_contacts")
        .select("id,email,domain,first_seen_at,last_seen_at,last_sent_at,suppressed_at,replied_at,source_run_id")
        .in("id", contactIds.slice(offset, offset + 200));
      if (contactsError) throw contactsError;
      rows.push(...((data as Contact[]) ?? []));
    }
    return rows;
  };

  const loadSavedListContacts = useCallback(async (listId: string) => {
    setLoadingLists((current) => new Set(current).add(listId));
    try {
      const rows = await fetchListContacts(listId);
      setListContacts((current) => ({ ...current, [listId]: rows }));
    } catch (listError) {
      setError(listError instanceof Error ? listError.message : "Could not load saved-list contacts.");
    } finally {
      setLoadingLists((current) => {
        const next = new Set(current);
        next.delete(listId);
        return next;
      });
    }
  }, []);

  useLayoutEffect(() => {
    if (snapshotOwnerId === userId) return;
    setSnapshotOwnerId(userId);
    const cacheRead = userId
      ? readEmailListsSnapshot(userId)
      : { snapshot: null, error: null };
    const snapshot = cacheRead.snapshot;
    setContacts(snapshot?.contacts ?? []);
    setLists(snapshot?.lists ?? []);
    setRuns(snapshot?.runs ?? []);
    setListContactCounts(snapshot?.listContactCounts ?? {});
    setBatchContacts(snapshot?.batchContacts ?? {});
    setListContacts(snapshot?.listContacts ?? {});
    setBatchListAssignments(snapshot?.batchListAssignments ?? (userId ? readBatchListAssignments(userId) : {}));
    setSection(snapshot?.section ?? "batches");
    setSearch(snapshot?.search ?? "");
    setDomainFilter(snapshot?.domainFilter ?? "");
    setFromDate(snapshot?.fromDate ?? "");
    setToDate(snapshot?.toDate ?? "");
    setSort(snapshot?.sort ?? "newest");
    setPage(snapshot?.page ?? 0);
    setTotal(snapshot?.total ?? 0);
    setUniqueTotal(snapshot?.uniqueTotal ?? 0);
    setLoading(!snapshot);
    setSnapshotReadError(cacheRead.error);
  }, [snapshotOwnerId, userId]);

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  useEffect(() => {
    expandedBatches.forEach((runId) => void loadBatchContacts(runId));
  }, [expandedBatches, loadBatchContacts]);

  useEffect(() => {
    expandedLists.forEach((listId) => {
      if (!listContacts[listId]) void loadSavedListContacts(listId);
    });
  }, [expandedLists, listContacts, loadSavedListContacts]);

  useEffect(() => {
    void loadLists();
    void loadRuns();
  }, [loadLists, loadRuns]);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    void supabase.from("email_messages").select("id,subject,body,format,updated_at")
      .order("updated_at", { ascending: false })
      .then(({ data, error: templateError }) => {
        if (!active) return;
        if (templateError) {
          setError(templateError.message);
          return;
        }
        setReminderTemplates(((data as ReminderTemplate[] | null) ?? []).filter(isReminderTemplate));
      });
    return () => { active = false; };
  }, [userId]);

  useEffect(() => {
    if (!userId || snapshotOwnerId !== userId) return;
    try {
      const snapshot: EmailListsSnapshot = {
        version: EMAIL_LISTS_CACHE_VERSION,
        userId,
        contacts,
        lists,
        runs,
        listContactCounts,
        batchContacts,
        listContacts,
        section,
        batchListAssignments,
        total,
        uniqueTotal,
        page,
        search,
        domainFilter,
        fromDate,
        toDate,
        sort,
      };
      window.localStorage.setItem(emailListsStorageKey(userId), JSON.stringify(snapshot));
      setSnapshotReadError(null);
    } catch (cacheError) {
      setSnapshotReadError(cacheError instanceof Error ? `Could not save Email Lists locally: ${cacheError.message}` : "Could not save Email Lists locally.");
    }
  }, [
    userId,
    snapshotOwnerId,
    contacts,
    lists,
    runs,
    listContactCounts,
    batchContacts,
    listContacts,
    section,
    batchListAssignments,
    total,
    uniqueTotal,
    page,
    search,
    domainFilter,
    fromDate,
    toDate,
    sort,
  ]);

  const toggleBatch = (runId: string) => {
    setExpandedBatches((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  const toggleSavedList = (listId: string) => {
    setExpandedLists((current) => {
      const next = new Set(current);
      if (next.has(listId)) next.delete(listId);
      else next.add(listId);
      return next;
    });
  };

  const startBatchCampaign = async (run: ScrapingRun) => {
    const linkedListId = batchListAssignments[run.id];
    if (!linkedListId || !lists.some((list) => list.id === linkedListId)) {
      setAssignmentRun(run);
      setAssignmentListId("");
      setAssignmentNewListName("");
      setAssignmentNewListCategory("General");
      setAssignmentCreatesList(false);
      return;
    }
    setOpeningAction(`message-${run.id}`);
    setError("");
    try {
      const emails = await fetchRunEmails(run.id);
      if (emails.length === 0) throw new Error("This batch has no saved contacts available to message.");
      onSendCampaign({
        runId: run.id,
        sourceRunId: run.id,
        batchLabel: run.batch_label || run.domain,
        emails,
      });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Could not load this batch for messaging.");
    } finally {
      setOpeningAction(null);
    }
  };

  const startBatchReminder = (run: ScrapingRun) => {
    setReminderRun(run);
    setReminderAudience("batch");
    setReminderTemplateId("");
    setReminderTemplateSearch("");
    setReminderSubject("");
    setReminderBody("");
    setError("");
  };

  const saveBatchAssignment = async () => {
    if (!user || !assignmentRun) return;
    const selectedList = assignmentCreatesList ? null : lists.find((list) => list.id === assignmentListId) ?? null;
    if (!assignmentCreatesList && !selectedList) {
      setError("Choose a saved list or create a new list.");
      return;
    }
    if (assignmentCreatesList && !assignmentNewListName.trim()) {
      setError("Enter a name for the new saved list.");
      return;
    }
    setBusy(true);
    setError("");
    let createdListId: string | null = null;
    try {
      let destinationList = selectedList;
      if (assignmentCreatesList) {
        const { data, error: createError } = await supabase.from("email_lists")
          .insert({
            user_id: user.id,
            name: assignmentNewListName.trim(),
            description: assignmentNewListCategory.trim() || "General",
          })
          .select("id,name,description,created_at")
          .single();
        if (createError) throw createError;
        destinationList = data as EmailList;
        createdListId = destinationList.id;
      }
      if (!destinationList) throw new Error("Could not select a destination contact list.");
      const emails = await fetchRunEmails(assignmentRun.id);
      if (emails.length === 0) throw new Error("This batch has no saved contacts available to add to a list.");

      const contactsByEmail = new Map<string, string>();
      for (let offset = 0; offset < emails.length; offset += 200) {
        const { data, error: contactsError } = await supabase.from("email_contacts")
          .select("id,email")
          .eq("user_id", user.id)
          .in("email", emails.slice(offset, offset + 200));
        if (contactsError) throw contactsError;
        (data ?? []).forEach((contact) => contactsByEmail.set(contact.email.toLowerCase(), contact.id));
      }
      const missingEmails = emails.filter((email) => !contactsByEmail.has(email.toLowerCase()));
      if (missingEmails.length > 0) {
        throw new Error(`${missingEmails.length.toLocaleString()} batch email${missingEmails.length === 1 ? " is" : "s are"} missing from saved contacts. Refresh the batch before assigning it.`);
      }
      const relations = emails.map((email) => ({
        user_id: user.id,
        list_id: destinationList.id,
        contact_id: contactsByEmail.get(email.toLowerCase())!,
      }));
      for (let offset = 0; offset < relations.length; offset += 500) {
        const { error: addError } = await supabase.from("email_list_contacts")
          .upsert(relations.slice(offset, offset + 500), { onConflict: "list_id,contact_id", ignoreDuplicates: true });
        if (addError) throw addError;
      }

      setLists((current) => current.some((list) => list.id === destinationList!.id)
        ? current
        : [...current, destinationList!].sort((a, b) => a.name.localeCompare(b.name)));
      setBatchListAssignments((current) => ({ ...current, [assignmentRun.id]: destinationList!.id }));
      setListContactCounts((current) => {
        const next = { ...current };
        delete next[destinationList!.id];
        return next;
      });
      setTargetList(destinationList.id);
      setNotice(`Saved ${emails.length.toLocaleString()} batch contacts in "${destinationList.name}". Send Message is ready for this batch.`);
      setAssignmentRun(null);
      await loadLists();
      if (expandedLists.has(destinationList.id)) void loadSavedListContacts(destinationList.id);
    } catch (assignmentError) {
      if (createdListId) {
        const { error: rollbackError } = await supabase.from("email_lists").delete().eq("id", createdListId);
        if (rollbackError) {
          setError(`${assignmentError instanceof Error ? assignmentError.message : "Could not assign this batch."} The newly created list could not be removed: ${rollbackError.message}`);
          return;
        }
      }
      setError(assignmentError instanceof Error ? assignmentError.message : "Could not assign this batch to a saved list.");
    } finally {
      setBusy(false);
    }
  };

  const saveReminderTemplate = async () => {
    if (!user || !reminderSubject.trim() || !reminderBody.trim()) {
      setError("Add a reminder subject and message before saving a reusable template.");
      return;
    }
    setSavingReminderTemplate(true);
    setError("");
    const { data, error: saveError } = await supabase.from("email_messages")
      .insert({
        user_id: user.id,
        subject: reminderSubject.trim(),
        body: reminderBody.trim(),
        format: "text",
      })
      .select("id,subject,body,format,updated_at")
      .single();
    if (saveError) {
      setError(saveError.message);
    } else {
      const saved = data as ReminderTemplate;
      setReminderTemplates((current) => [saved, ...current.filter((template) => template.id !== saved.id)]);
      setReminderTemplateId(saved.id);
      setNotice("Reminder message saved for reuse.");
    }
    setSavingReminderTemplate(false);
  };

  const continueBatchReminder = async () => {
    if (!reminderRun || !reminderSubject.trim() || !reminderBody.trim()) {
      setError("Choose a saved reminder message or draft a subject and message.");
      return;
    }
    setOpeningAction(`reminder-${reminderRun.id}`);
    setError("");
    try {
      let emails: string[];
      let sourceRunId: string | null = null;
      let batchLabel: string;
      if (reminderAudience === "batch") {
        emails = await fetchRunEmails(reminderRun.id);
        sourceRunId = reminderRun.id;
        batchLabel = reminderRun.batch_label || reminderRun.domain;
      } else {
        const list = lists.find((item) => item.id === reminderAudience);
        if (!list) throw new Error("Choose a saved contact list.");
        const rows = await fetchListContacts(list.id);
        emails = [...new Set(rows.map((contact) => contact.email.toLowerCase()))];
        batchLabel = list.name;
      }
      onSendReminder({
        runId: `reminder-${reminderRun.id}-${reminderAudience}-${Date.now()}`,
        sourceRunId,
        batchLabel,
        emails,
        reminderSubject: reminderSubject.trim(),
        reminderBody: reminderBody.trim(),
      });
      setReminderRun(null);
    } catch (reminderError) {
      setError(reminderError instanceof Error ? reminderError.message : "Could not prepare reminder recipients.");
    } finally {
      setOpeningAction(null);
    }
  };

  const startListCampaign = async (list: EmailList) => {
    setOpeningAction(`message-${list.id}`);
    setError("");
    try {
      const rows = await fetchListContacts(list.id);
      if (rows.length === 0) throw new Error("This saved list has no contacts.");
      onSendCampaign({
        runId: list.id,
        sourceRunId: null,
        batchLabel: list.name,
        emails: rows.map((contact) => contact.email),
      });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Could not load this list for messaging.");
    } finally {
      setOpeningAction(null);
    }
  };

  const startListReminder = async (list: EmailList) => {
    setOpeningAction(`reminder-${list.id}`);
    setError("");
    try {
      const rows = await fetchListContacts(list.id);
      onSendReminder({
        runId: list.id,
        sourceRunId: null,
        batchLabel: list.name,
        emails: rows.map((contact) => contact.email),
      });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Could not load reminder recipients.");
    } finally {
      setOpeningAction(null);
    }
  };

  const matchesContactFilters = (contact: Contact) => {
    const normalizedSearch = search.trim().toLowerCase();
    if (normalizedSearch && !`${contact.email} ${contact.domain ?? ""}`.toLowerCase().includes(normalizedSearch)) return false;
    if (domainFilter.trim() && contact.domain?.toLowerCase() !== domainFilter.trim().toLowerCase()) return false;
    if (fromDate && contact.last_seen_at < new Date(`${fromDate}T00:00:00`).toISOString()) return false;
    if (toDate && contact.last_seen_at > new Date(`${toDate}T23:59:59.999`).toISOString()) return false;
    return true;
  };

  const batchLabels = new Map(runs.map((run) => [run.id, run.batch_label || run.domain || "Scrape batch"]));

  const toggleContact = (id: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectVisible = () => {
    setSelected((current) => {
      const next = new Set(current);
      const allSelected = contacts.every((contact) => next.has(contact.id));
      contacts.forEach((contact) => allSelected ? next.delete(contact.id) : next.add(contact.id));
      return next;
    });
  };

  const createList = async () => {
    if (!user || !newListName.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    const { data, error: createError } = await supabase
      .from("email_lists")
      .insert({ user_id: user.id, name: newListName.trim(), description: newListCategory.trim() || "General" })
      .select("id,name,description,created_at")
      .single();
    setBusy(false);
    if (createError) {
      setError(createError.message);
      return;
    }
    setLists((current) => [...current, data as EmailList].sort((a, b) => a.name.localeCompare(b.name)));
    setListContactCounts((current) => ({ ...current, [data.id]: 0 }));
    setTargetList(data.id);
    setNewListName("");
    setSection("lists");
    setExpandedLists((current) => new Set(current).add(data.id));
    setAddingEmailsToListId(data.id);
    setListAddSource("");
    setListAddSourceContacts([]);
    setListAddSelected(new Set());
    setNotice("List created. Add emails below.");
  };

  const startEditingList = (list: EmailList) => {
    setEditingListId(list.id);
    setEditingListName(list.name);
    setEditingListCategory(list.description ?? "");
    setExpandedLists((current) => new Set(current).add(list.id));
  };

  const saveListDetails = async (listId: string) => {
    if (!editingListName.trim()) {
      setError("Enter a name for this contact list.");
      return;
    }
    setBusy(true);
    setError("");
    const { data, error: updateError } = await supabase.from("email_lists")
      .update({ name: editingListName.trim(), description: editingListCategory.trim() || "General" })
      .eq("id", listId)
      .select("id,name,description,created_at")
      .single();
    setBusy(false);
    if (updateError) {
      setError(updateError.message);
      return;
    }
    const updatedList = data as EmailList;
    setLists((current) => current.map((list) => list.id === listId ? updatedList : list).sort((a, b) => a.name.localeCompare(b.name)));
    setEditingListId(null);
    setNotice(`Updated "${updatedList.name}".`);
  };

  const loadListAddSource = async (source: string) => {
    setListAddSource(source);
    setListAddSourceContacts([]);
    setListAddSelected(new Set());
    setListAddSearch("");
    setError("");
    if (!source) return;
    setListAddSourceLoading(true);
    try {
      const [kind, id] = source.split(":", 2);
      const rows = kind === "batch"
        ? await fetchBatchContacts(id)
        : kind === "list"
          ? await fetchListContacts(id)
          : [];
      if (kind !== "batch" && kind !== "list") throw new Error("Choose a saved list or valid email batch.");
      setListAddSourceContacts(rows);
    } catch (sourceError) {
      setError(sourceError instanceof Error ? sourceError.message : "Could not load contacts from that source.");
    } finally {
      setListAddSourceLoading(false);
    }
  };

  const toggleListAddContact = (contactId: string) => {
    setListAddSelected((current) => {
      const next = new Set(current);
      if (next.has(contactId)) next.delete(contactId);
      else next.add(contactId);
      return next;
    });
  };

  const selectListAddCount = () => {
    const requested = Number.parseInt(listAddSelectionCount, 10);
    const visible = listAddSourceContacts.filter((contact) => contact.email.toLowerCase().includes(listAddSearch.trim().toLowerCase()));
    if (!Number.isInteger(requested) || requested < 1) {
      setError("Enter a contact count greater than zero.");
      return;
    }
    const ids = visible.slice(0, requested).map((contact) => contact.id);
    setListAddSelected(new Set(ids));
    setNotice(`Selected ${ids.length.toLocaleString()} contacts.`);
    setError("");
  };

  const addSelectedEmailsToList = async (listId: string) => {
    if (!user || listAddSelected.size === 0) return;
    setBusy(true);
    setError("");
    setNotice("");
    const relations = [...listAddSelected].map((contact_id) => ({
      user_id: user.id,
      list_id: listId,
      contact_id,
    }));
    let added = 0;
    try {
      for (let offset = 0; offset < relations.length; offset += 500) {
        const { data, error: addError } = await supabase.from("email_list_contacts")
          .upsert(relations.slice(offset, offset + 500), { onConflict: "list_id,contact_id", ignoreDuplicates: true })
          .select("contact_id");
        if (addError) throw addError;
        added += data?.length ?? 0;
      }
      const refreshedRows = await fetchListContacts(listId);
      setListContacts((current) => ({ ...current, [listId]: refreshedRows }));
      await loadLists();
      setListAddSelected(new Set());
      setNotice(`Added ${added.toLocaleString()} emails; ${(relations.length - added).toLocaleString()} duplicates skipped.`);
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : "Could not add selected contacts to this list.");
    } finally {
      setBusy(false);
    }
  };

  const addManualEmailsToList = async (listId: string) => {
    if (!user) {
      setError("Sign in to add email contacts.");
      return;
    }
    const entries = manualListEmails.split(/[,\s;]+/).map((email) => email.trim().toLowerCase()).filter(Boolean);
    const validEntries = entries.filter((email) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
    const uniqueEmails = [...new Set(validEntries)];
    const invalidCount = entries.length - validEntries.length;
    if (entries.length === 0) {
      setError("Enter at least one email address.");
      return;
    }
    if (uniqueEmails.length === 0) {
      setManualListEmails("");
      setNotice(`Added 0 emails; ${invalidCount.toLocaleString()} invalid entries skipped.`);
      setError("");
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");
    let added = 0;
    try {
      const now = new Date().toISOString();
      for (let offset = 0; offset < uniqueEmails.length; offset += 500) {
        const emails = uniqueEmails.slice(offset, offset + 500);
        const contactRows = emails.map((email) => ({
          user_id: user.id,
          email,
          domain: email.slice(email.lastIndexOf("@") + 1),
          first_seen_at: now,
          last_seen_at: now,
        }));
        const { error: contactError } = await supabase.from("email_contacts")
          .upsert(contactRows, { onConflict: "user_id,email", ignoreDuplicates: true });
        if (contactError) throw new Error(`Could not save pasted contacts: ${contactError.message}`);

        const contactIds: Array<{ id: string }> = [];
        for (let emailOffset = 0; emailOffset < emails.length; emailOffset += 200) {
          const { data, error: lookupError } = await supabase.from("email_contacts").select("id")
            .eq("user_id", user.id)
            .in("email", emails.slice(emailOffset, emailOffset + 200));
          if (lookupError) throw new Error(`Could not load saved contacts: ${lookupError.message}`);
          contactIds.push(...((data ?? []) as Array<{ id: string }>));
        }
        if (contactIds.length !== emails.length) throw new Error("Some pasted contacts could not be found after saving.");

        for (let idOffset = 0; idOffset < contactIds.length; idOffset += 500) {
          const { data, error: addError } = await supabase.from("email_list_contacts")
            .upsert(contactIds.slice(idOffset, idOffset + 500).map(({ id: contact_id }) => ({
              user_id: user.id,
              list_id: listId,
              contact_id,
            })), { onConflict: "list_id,contact_id", ignoreDuplicates: true })
            .select("contact_id");
          if (addError) throw new Error(`Could not add contacts to this list: ${addError.message}`);
          added += data?.length ?? 0;
        }
      }
      setManualListEmails("");
      const refreshedRows = await fetchListContacts(listId);
      setListContacts((current) => ({ ...current, [listId]: refreshedRows }));
      await loadLists();
      const duplicateCount = validEntries.length - added;
      setNotice(`Added ${added.toLocaleString()} emails; ${duplicateCount.toLocaleString()} duplicates and ${invalidCount.toLocaleString()} invalid entries skipped.`);
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : "Could not add pasted email addresses to this list.");
    } finally {
      setBusy(false);
    }
  };

  const removeContactFromList = async (listId: string, contact: Contact) => {
    const { error: removeError } = await supabase.from("email_list_contacts")
      .delete()
      .eq("list_id", listId)
      .eq("contact_id", contact.id);
    if (removeError) {
      setError(removeError.message);
      return;
    }
    setListContacts((current) => ({
      ...current,
      [listId]: (current[listId] ?? []).filter((row) => row.id !== contact.id),
    }));
    await loadLists();
    setNotice(`Removed ${contact.email} from this list. The email remains in your saved contacts.`);
  };

  const addSelectedToList = async () => {
    if (!user || !targetList || selected.size === 0) return;
    setBusy(true);
    setError("");
    const rows = [...selected].map((contact_id) => ({ user_id: user.id, list_id: targetList, contact_id }));
    const { data, error: addError } = await supabase
      .from("email_list_contacts")
      .upsert(rows, { onConflict: "list_id,contact_id", ignoreDuplicates: true })
      .select("contact_id");
    setBusy(false);
    if (addError) setError(addError.message);
    else {
      const added = data?.length ?? 0;
      setNotice(`Added ${added.toLocaleString()} contacts; ${(rows.length - added).toLocaleString()} duplicates skipped.`);
      await loadLists();
    }
  };

  const addManualEmails = async () => {
    if (!user) {
      setError("Sign in to add email contacts.");
      return;
    }

    const entries = manualEmails.split(/[,\s;]+/).map((email) => email.trim().toLowerCase()).filter(Boolean);
    if (entries.length === 0) {
      setError("Enter at least one email address.");
      return;
    }

    const validEntries = entries.filter((email) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
    const uniqueEmails = [...new Set(validEntries)];
    const invalidEmails = [...new Set(entries.filter((email) => !email.length || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))];
    if (uniqueEmails.length === 0) {
      setError(`No valid email addresses found. Check: ${invalidEmails.slice(0, 10).join(", ")}`);
      return;
    }

    setBusy(true);
    setError("");
    setNotice("");
    let added = 0;
    let insertError = "";
    const now = new Date().toISOString();
    for (let offset = 0; offset < uniqueEmails.length; offset += 500) {
      const rows = uniqueEmails.slice(offset, offset + 500).map((email) => ({
        user_id: user.id,
        email,
        domain: email.slice(email.lastIndexOf("@") + 1),
        first_seen_at: now,
        last_seen_at: now,
      }));
      const { data, error: batchError } = await supabase
        .from("email_contacts")
        .upsert(rows, { onConflict: "user_id,email", ignoreDuplicates: true })
        .select("id");
      if (batchError) {
        insertError = batchError.message;
        break;
      }
      added += data?.length ?? 0;
    }
    setBusy(false);
    if (!insertError) setManualEmails("");

    const skippedDuplicates = validEntries.length - added;
    if (added > 0) {
      setNotice(`Added ${added} email contact${added === 1 ? "" : "s"}${skippedDuplicates > 0 ? `; skipped ${skippedDuplicates} duplicate${skippedDuplicates === 1 ? "" : "s"}` : ""}.`);
    }
    const errors: string[] = [];
    if (invalidEmails.length > 0) {
      errors.push(`Skipped invalid email${invalidEmails.length === 1 ? "" : "s"}: ${invalidEmails.slice(0, 10).join(", ")}${invalidEmails.length > 10 ? ", ..." : ""}`);
    }
    if (insertError) errors.push(`Added ${added} contact${added === 1 ? "" : "s"} before an error: ${insertError}`);
    if (errors.length > 0) setError(errors.join(" "));

    if (insertError && added === 0) return;
    if (search.trim() || domainFilter.trim() || fromDate || toDate || sort !== "newest") {
      setSearch("");
      setDomainFilter("");
      setFromDate("");
      setToDate("");
      setSort("newest");
      setPage(0);
    } else {
      await loadContacts();
    }
  };

  const selectAllFiltered = async () => {
    setBusy(true);
    setError("");
    try {
      const ids: string[] = [];
      for (let offset = 0; offset < total; offset += 1000) {
        const { data, error: selectError } = await makeQuery().range(offset, offset + 999);
        if (selectError) throw selectError;
        ids.push(...((data as Contact[] | null) ?? []).map((contact) => contact.id));
      }
      setSelected(new Set(ids));
      setNotice(`Selected all ${ids.length.toLocaleString()} contacts matching these filters.`);
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : "Could not select the filtered contacts.");
    }
    setBusy(false);
  };

  const createListFromFiltered = async () => {
    if (!user || !newListName.trim()) return;
    setBusy(true);
    setError("");
    setNotice("");
    let createdList: EmailList | null = null;
    try {
      const rows = await exportRows();
      if (rows.length === 0) throw new Error("No contacts match the current filters.");
      const { data, error: createError } = await supabase.from("email_lists")
        .insert({ user_id: user.id, name: newListName.trim(), description: newListCategory.trim() || "General" })
        .select("id,name,description,created_at").single();
      if (createError) throw createError;
      createdList = data as EmailList;

      for (let offset = 0; offset < rows.length; offset += 500) {
        const relations = rows.slice(offset, offset + 500).map((contact) => ({
          user_id: user.id,
          list_id: createdList!.id,
          contact_id: contact.id,
        }));
        const { error: addError } = await supabase.from("email_list_contacts")
          .upsert(relations, { onConflict: "list_id,contact_id", ignoreDuplicates: true });
        if (addError) throw addError;
      }

      setLists((current) => [...current, createdList!].sort((a, b) => a.name.localeCompare(b.name)));
      setListContactCounts((current) => ({ ...current, [createdList!.id]: rows.length }));
      setTargetList(createdList.id);
      setNewListName("");
      setNotice(`Created "${createdList.name}" with ${rows.length.toLocaleString()} filtered contacts.`);
    } catch (createError) {
      if (createdList) await supabase.from("email_lists").delete().eq("id", createdList.id);
      setError(createError instanceof Error ? createError.message : "Could not save this filtered list.");
    }
    setBusy(false);
  };

  const exportRows = async () => {
    const rows: Contact[] = [];
    for (let offset = 0; offset < total; offset += 1000) {
      const { data, error: exportError } = await makeQuery().range(offset, offset + 999);
      if (exportError) throw exportError;
      rows.push(...((data as Contact[]) ?? []));
    }
    return rows;
  };

  const exportCsv = async () => {
    setBusy(true);
    setError("");
    try {
      const rows = await exportRows();
      const csv = [
        ["Email", "Domain", "First seen", "Last seen", "Last sent", "Replied", "Suppressed"].map(escapeCsv).join(","),
        ...rows.map((contact) => [
          contact.email, contact.domain ?? "", contact.first_seen_at, contact.last_seen_at,
          contact.last_sent_at ?? "", contact.replied_at ?? "", contact.suppressed_at ?? "",
        ].map(escapeCsv).join(",")),
      ].join("\r\n");
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `netvantage-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Could not export contacts.");
    }
    setBusy(false);
  };

  const exportPdf = async () => {
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setError("Allow pop-ups to print this list as a PDF.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const rows = await exportRows();
      printWindow.document.write(`<!doctype html><title>NetVantage email list</title><style>body{font:12px Arial,sans-serif;color:#111;padding:24px}h1{font-size:20px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px;border-bottom:1px solid #ddd;overflow-wrap:anywhere}th{background:#f2f2f2}@media print{body{padding:0}}</style><h1>Email contacts (${rows.length})</h1><table><thead><tr><th>Email</th><th>Domain</th><th>Last seen</th><th>Replied</th></tr></thead><tbody>${rows.map((contact) => `<tr><td>${escapeHtml(contact.email)}</td><td>${escapeHtml(contact.domain ?? "")}</td><td>${escapeHtml(new Date(contact.last_seen_at).toLocaleString())}</td><td>${escapeHtml(contact.replied_at ? new Date(contact.replied_at).toLocaleString() : "No")}</td></tr>`).join("")}</tbody></table>`);
      printWindow.document.close();
      printWindow.focus();
      printWindow.print();
    } catch (exportError) {
      printWindow.close();
      setError(exportError instanceof Error ? exportError.message : "Could not prepare PDF export.");
    }
    setBusy(false);
  };

  const deleteList = async (id: string) => {
    const list = lists.find((item) => item.id === id);
    if (!list || !window.confirm(`Delete the list "${list.name}" and its membership? Saved email contacts will remain in your master contacts.`)) return;
    setBusy(true);
    setError("");
    const { error: deleteError } = await supabase.from("email_lists").delete().eq("id", id);
    setBusy(false);
    if (deleteError) {
      setError(deleteError.message);
    } else {
      setLists((current) => current.filter((list) => list.id !== id));
      setListContactCounts((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setListContacts((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setExpandedLists((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      if (targetList === id) setTargetList("");
      if (listAddSource === `list:${id}`) {
        setListAddSource("");
        setListAddSourceContacts([]);
        setListAddSelected(new Set());
      }
      if (addingEmailsToListId === id) setAddingEmailsToListId(null);
      if (editingListId === id) setEditingListId(null);
      setNotice(`Deleted "${list.name}". Saved contacts remain available.`);
    }
  };

  const deleteContacts = async (ids: string[]) => {
    if (!user || ids.length === 0) return;
    const contactIds = [...new Set(ids)];
    const description = contactIds.length === 1
      ? "this email contact"
      : `${contactIds.length.toLocaleString()} selected email contacts`;
    if (!window.confirm(`Permanently delete ${description}?`)) return;

    setBusy(true);
    setError("");
    setNotice("");
    const deletedIds: string[] = [];
    let deleteError = "";
    for (let offset = 0; offset < contactIds.length; offset += 500) {
      const { data, error: batchError } = await supabase
        .from("email_contacts")
        .delete()
        .eq("user_id", user.id)
        .in("id", contactIds.slice(offset, offset + 500))
        .select("id");
      if (batchError) {
        deleteError = batchError.message;
        break;
      }
      deletedIds.push(...(data ?? []).map((contact) => contact.id));
    }

    if (deletedIds.length > 0) {
      const deleted = new Set(deletedIds);
      setSelected((current) => new Set([...current].filter((id) => !deleted.has(id))));
      if (page === 0) await loadContacts();
      else setPage(0);
    }

    if (deleteError) {
      setError(`Deleted ${deletedIds.length.toLocaleString()} of ${contactIds.length.toLocaleString()} contacts before an error: ${deleteError}`);
    } else {
      setNotice(`Deleted ${deletedIds.length.toLocaleString()} contact${deletedIds.length === 1 ? "" : "s"}.`);
    }
    setBusy(false);
  };

  return (
    <div className="email-lists-page w-full px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <div className="flex flex-wrap items-end justify-between gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-bold mb-2">Email Lists</h1>
          <p className="text-neutral-600">Browse email lists, manage contacts, and organize saved lists.</p>
        </div>
        {section === "all" && <div className="flex flex-wrap gap-2">
          <button onClick={exportCsv} disabled={busy || total === 0} className="inline-flex items-center gap-2 px-4 py-2.5 border border-neutral-200 bg-white rounded-lg text-sm font-medium disabled:opacity-50">
            <Download size={16} /> CSV
          </button>
          <button onClick={exportPdf} disabled={busy || total === 0} className="inline-flex items-center gap-2 px-4 py-2.5 border border-neutral-200 bg-white rounded-lg text-sm font-medium disabled:opacity-50">
            <Printer size={16} /> PDF
          </button>
        </div>}
      </div>

      <section aria-label="Contact summary" className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-neutral-200 bg-white p-5">
        <div className="flex items-center gap-3"><div className="flex h-11 w-11 items-center justify-center rounded-lg bg-primary-50 text-primary-700"><Users size={20} /></div><div><p className="text-sm font-medium text-neutral-500">Unique scraped contacts</p><p className="mt-1 text-2xl font-semibold text-neutral-900">{uniqueTotal.toLocaleString()}</p></div></div>
        <p className="text-sm text-neutral-500">{total.toLocaleString()} match the current filters</p>
      </section>

      {error && <p role="alert" className="mb-4 p-3 border border-red-300 bg-red-50 text-red-700 rounded-lg text-sm">{error}</p>}
      {snapshotReadError && <p role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{snapshotReadError}</p>}
      {notice && <p role="status" className="mb-4 p-3 border border-green-300 bg-green-50 text-green-800 rounded-lg text-sm">{notice}</p>}

      <div className="mb-5 flex flex-col gap-3 sm:flex-row">
        <label className="relative min-w-0 flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
          <input
            value={search}
            onChange={(event) => { setSearch(event.target.value); setPage(0); }}
            onKeyDown={(event) => { if (event.key === "Enter") setSection("all"); }}
            placeholder="Search email or domain across all batches"
            className="w-full rounded-lg border border-neutral-200 py-2.5 pl-9 pr-3 text-sm"
          />
        </label>
        <button onClick={() => setSection("all")} className="rounded-lg border border-neutral-200 bg-white px-4 py-2.5 text-sm font-medium hover:border-primary-300">
          View matching contacts
        </button>
      </div>

      <nav aria-label="Email list views" className="mb-6 flex flex-wrap gap-2 border-b border-neutral-200 pb-3">
        {([
          ["batches", "Scrape batches", Layers3],
          ["all", "View all", Users],
          ["lists", "Saved lists", Mail],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            onClick={() => setSection(key)}
            aria-current={section === key ? "page" : undefined}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium ${section === key ? "bg-primary-600 text-white" : "border border-neutral-200 bg-white text-neutral-700 hover:border-primary-300"}`}
          >
            <Icon size={16} />{label}
          </button>
        ))}
      </nav>

      {section === "batches" && <section aria-label="Scrape batches" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold">Scrape batches</h2>
            <p className="mt-1 text-sm text-neutral-500">Contacts are grouped by their originating email-scraping run. Expand a batch for individual delivery states.</p>
          </div>
          <p className="text-sm text-neutral-500">{runs.length.toLocaleString()} batches</p>
        </div>
        {runs.map((run) => {
          const isExpanded = expandedBatches.has(run.id);
          const rows = batchContacts[run.id] ?? [];
          const visibleRows = rows.filter(matchesContactFilters);
          const sentCount = rows.filter((contact) => contact.last_sent_at).length;
          const repliedCount = rows.filter((contact) => contact.replied_at).length;
          const suppressedCount = rows.filter((contact) => contact.suppressed_at).length;
          const sourceLabel = run.source_type === "maps"
            ? "Valid email list · Maps scrape"
            : "Valid email list";
          const linkedList = lists.find((list) => list.id === batchListAssignments[run.id]);
          const statusClass = run.status === "completed"
            ? "bg-green-50 text-green-700"
            : run.status === "failed"
              ? "bg-red-50 text-red-700"
              : "bg-amber-50 text-amber-800";
          return <article key={run.id} className="overflow-hidden rounded-xl border border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900">
            <div className="flex flex-col gap-4 p-4 sm:p-5 lg:flex-row lg:items-center">
              <button type="button" onClick={() => toggleBatch(run.id)} aria-expanded={isExpanded} className="flex min-w-0 flex-1 items-start gap-3 text-left">
                <span className="mt-0.5 rounded-lg bg-primary-50 p-2 text-primary-700"><Layers3 size={18} /></span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="break-words text-base font-semibold text-neutral-900 dark:text-neutral-100">Valid Email List</span>
                    <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">Batch: {run.batch_label || run.domain || "Email scrape"}</span>
                    <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold capitalize ${statusClass}`}>{run.status.replace(/_/g, " ")}</span>
                  </span>
                  <span className="mt-1 block break-all text-sm font-medium text-neutral-600 dark:text-neutral-300">{sourceLabel}{run.domain ? ` · Source URL: ${run.domain}` : run.source_query ? ` · Source: ${run.source_query}` : ""}</span>
                  {linkedList && <span className="mt-1 inline-flex rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">Saved in {linkedList.name}</span>}
                </span>
                {isExpanded ? <ChevronUp size={18} className="mt-1 shrink-0 text-neutral-500" /> : <ChevronDown size={18} className="mt-1 shrink-0 text-neutral-500" />}
              </button>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:min-w-[370px]">
                <div className="rounded-lg bg-neutral-50 px-3 py-2 dark:bg-neutral-800"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Total emails</p><p className="mt-1 font-semibold text-neutral-900 dark:text-neutral-100">{run.total_emails.toLocaleString()}</p></div>
                <div className="rounded-lg bg-neutral-50 px-3 py-2 dark:bg-neutral-800"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Date &amp; time</p><time dateTime={run.created_at} className="mt-1 flex items-center gap-1.5 text-sm font-medium text-neutral-800 dark:text-neutral-100"><CalendarDays size={14} />{formatDateTime(run.created_at)}</time></div>
                <div className="col-span-2 rounded-lg bg-neutral-50 px-3 py-2 sm:col-span-1 dark:bg-neutral-800"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Delivery status</p><p className="mt-1 text-xs font-medium text-neutral-700 dark:text-neutral-300">{isExpanded ? `${sentCount} sent · ${repliedCount} replied · ${suppressedCount} suppressed` : "Expand to view contact activity"}</p></div>
              </div>
              <div className="flex flex-wrap gap-2 lg:justify-end">
                <button type="button" onClick={() => void startBatchCampaign(run)} disabled={openingAction !== null} className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
                  {openingAction === `message-${run.id}` ? <Loader2 size={15} className="animate-spin" /> : <MessageSquare size={15} />}Send Message
                </button>
                <button type="button" onClick={() => void startBatchReminder(run)} disabled={openingAction !== null} className="inline-flex items-center justify-center gap-2 rounded-lg border border-neutral-200 px-3 py-2.5 text-sm font-semibold text-neutral-700 hover:border-primary-300 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-200">
                  {openingAction === `reminder-${run.id}` ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}Send Reminder
                </button>
              </div>
            </div>
            {isExpanded && <div className="border-t border-neutral-200 px-4 py-4 sm:px-5 dark:border-neutral-700">
              {loadingBatches.has(run.id)
                ? <NetvantagePreloader statusText="Loading batch contacts..." />
                : visibleRows.length === 0
                  ? <p className="py-5 text-sm text-neutral-500">No contacts from this batch match the current filters.</p>
                  : <div className="overflow-x-auto">
                    <table className="w-full min-w-[600px] text-left text-sm">
                      <thead className="text-xs text-neutral-500"><tr><th className="pb-2 pr-3">Select</th><th className="pb-2 pr-3">Email</th><th className="pb-2 pr-3">Domain</th><th className="pb-2 pr-3">Scraped</th><th className="pb-2">Delivery</th></tr></thead>
                      <tbody className="divide-y divide-neutral-100">
                        {visibleRows.map((contact) => <tr key={contact.id}>
                          <td className="py-2 pr-3"><input aria-label={`Select ${contact.email}`} type="checkbox" checked={selected.has(contact.id)} onChange={() => toggleContact(contact.id)} /></td>
                          <td className="break-all py-2 pr-3 font-mono text-neutral-800">{contact.email}</td>
                          <td className="py-2 pr-3 text-neutral-600">{contact.domain ?? "-"}</td>
                          <td className="whitespace-nowrap py-2 pr-3 text-neutral-600">{new Date(contact.last_seen_at).toLocaleDateString()}</td>
                          <td className="py-2 text-xs">{contact.replied_at ? "Replied" : contact.suppressed_at ? "Suppressed" : contact.last_sent_at ? "Previously sent" : "Not sent"}</td>
                        </tr>)}
                      </tbody>
                    </table>
                    <p className="mt-3 text-xs text-neutral-500">{visibleRows.length.toLocaleString()} of {rows.length.toLocaleString()} contacts match the current filters in this batch. Selected contacts remain selected in View All.</p>
                  </div>}
            </div>}
          </article>;
        })}
        {runs.length === 0 && <p className="rounded-xl border border-dashed border-neutral-300 bg-white p-10 text-center text-sm text-neutral-500">Completed scrape batches with email contacts will appear here.</p>}
      </section>}

      {section === "all" && <section className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          <div className="mb-5">
            <h2 className="text-xl font-semibold">View all scraped contacts</h2>
            <p className="mt-1 text-sm text-neutral-500">The unified master list across every scrape batch. Search here to find contacts globally, select them, and export or organize them.</p>
          </div>
          <section aria-label="Add email contacts manually" className="mb-5 rounded-lg border border-neutral-200 bg-white p-4">
            <div className="mb-3">
              <h2 className="text-sm font-semibold text-neutral-900">Add emails manually</h2>
              <p className="mt-1 text-xs text-neutral-500">Enter one or more email addresses, separated by commas or new lines.</p>
            </div>
            <div className="flex flex-col gap-3 sm:flex-row">
              <textarea
                value={manualEmails}
                onChange={(event) => setManualEmails(event.target.value)}
                placeholder={"name@example.com\nanother@example.com"}
                rows={2}
                aria-label="Email addresses to add"
                className="min-h-12 flex-1 resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm"
              />
              <button
                type="button"
                onClick={() => void addManualEmails()}
                disabled={busy || !manualEmails.trim()}
                className="inline-flex items-center justify-center gap-2 self-start rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50 sm:self-stretch"
              >
                {busy ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
                Add emails
              </button>
            </div>
          </section>

          <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <label className="relative min-w-0">
              <Filter size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
              <input value={domainFilter} onChange={(event) => { setDomainFilter(event.target.value); setPage(0); }} placeholder="Exact domain" className="w-full pl-9 pr-3 py-2.5 border border-neutral-200 rounded-lg text-sm" />
            </label>
            <label className="min-w-0 text-xs text-neutral-500">From <input type="date" value={fromDate} onChange={(event) => { setFromDate(event.target.value); setPage(0); }} className="mt-1 block w-full min-w-0 px-2 py-2 border border-neutral-200 rounded-lg text-sm text-neutral-800" /></label>
            <label className="min-w-0 text-xs text-neutral-500">Through <input type="date" value={toDate} onChange={(event) => { setToDate(event.target.value); setPage(0); }} className="mt-1 block w-full min-w-0 px-2 py-2 border border-neutral-200 rounded-lg text-sm text-neutral-800" /></label>
            <label className="min-w-0 text-xs text-neutral-500">Sort
              <select value={sort} onChange={(event) => { setSort(event.target.value as typeof sort); setPage(0); }} className="mt-1 block w-full min-w-0 px-3 py-2 border border-neutral-200 rounded-lg bg-white text-sm text-neutral-800">
                <option value="newest">Recently scraped</option><option value="oldest">Oldest first</option><option value="email">A to Z</option>
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <label className="inline-flex items-center gap-2 text-sm text-neutral-600"><input type="checkbox" checked={contacts.length > 0 && contacts.every((contact) => selected.has(contact.id))} onChange={selectVisible} /> Select page</label>
            <div className="flex flex-wrap items-center gap-3"><button onClick={() => void selectAllFiltered()} disabled={busy || loading || total === 0} className="text-sm font-medium text-primary-700 hover:text-primary-800 disabled:opacity-50">Select all filtered contacts</button><span className="text-sm text-neutral-500">{selected.size.toLocaleString()} selected</span><button onClick={() => void deleteContacts([...selected])} disabled={busy || selected.size === 0} className="inline-flex items-center gap-1.5 text-sm font-medium text-red-600 hover:text-red-700 disabled:opacity-50"><Trash2 size={15} /> Delete selected</button></div>
          </div>

          <div className="overflow-x-auto border border-neutral-200 rounded-lg bg-white">
            <table className="w-full min-w-[760px] text-sm text-left">
              <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3 w-10"></th><th className="p-3">Email</th><th className="p-3">Domain</th><th className="p-3">Origin batch</th><th className="p-3">Last scraped</th><th className="p-3">Delivery</th><th className="p-3 w-12"></th></tr></thead>
              <tbody className="divide-y divide-neutral-100">
                {loading ? <tr><td colSpan={7}><NetvantagePreloader statusText="Loading saved contacts..." /></td></tr>
                  : contacts.length === 0 ? <tr><td colSpan={7} className="p-10 text-center text-neutral-500">No contacts match these filters.</td></tr>
                  : contacts.map((contact) => <tr key={contact.id} className="hover:bg-neutral-50">
                    <td className="p-3"><input aria-label={`Select ${contact.email}`} type="checkbox" checked={selected.has(contact.id)} onChange={() => toggleContact(contact.id)} /></td>
                    <td className="p-3 font-mono text-neutral-800">{contact.email}</td>
                    <td className="p-3 text-neutral-600">{contact.domain ?? "-"}</td>
                    <td className="max-w-52 truncate p-3 text-neutral-600">{contact.source_run_id ? batchLabels.get(contact.source_run_id) ?? "Scrape batch" : "Manual / unassigned"}</td>
                    <td className="p-3 text-neutral-600 whitespace-nowrap">{new Date(contact.last_seen_at).toLocaleDateString()}</td>
                    <td className="p-3 text-xs">{contact.replied_at ? <span className="font-medium text-blue-700">Replied</span> : contact.suppressed_at ? <span className="text-red-600">Suppressed</span> : contact.last_sent_at ? <span className="text-neutral-500">Previously sent</span> : <span className="text-green-700">Not sent</span>}</td>
                    <td className="p-3"><button onClick={() => void deleteContacts([contact.id])} disabled={busy} title={`Delete ${contact.email}`} aria-label={`Delete ${contact.email}`} className="rounded p-1 text-neutral-400 hover:text-red-600 disabled:opacity-50"><Trash2 size={16} /></button></td>
                  </tr>)}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-neutral-500">
            <span>{total === 0 ? "0" : `${(page * PAGE_SIZE + 1).toLocaleString()}-${Math.min((page + 1) * PAGE_SIZE, total).toLocaleString()}`} of {total.toLocaleString()}</span>
            <div className="flex gap-2"><button disabled={page === 0 || loading} onClick={() => setPage((value) => value - 1)} className="px-3 py-1.5 border border-neutral-200 rounded disabled:opacity-40">Previous</button><button disabled={(page + 1) * PAGE_SIZE >= total || loading} onClick={() => setPage((value) => value + 1)} className="px-3 py-1.5 border border-neutral-200 rounded disabled:opacity-40">Next</button></div>
          </div>
        </div>

        <aside className="border border-neutral-200 bg-white rounded-lg p-5">
          <h2 className="font-semibold flex items-center gap-2"><Mail size={17} /> Organize contacts</h2>
          <p className="text-sm text-neutral-500 mt-1 mb-4">Create custom lists and save selected or filtered contacts for reuse.</p>
          <label className="mb-2 block text-xs font-medium text-neutral-600">Category
            <input value={newListCategory} onChange={(event) => setNewListCategory(event.target.value)} maxLength={120} placeholder="e.g. Prospects" className="mt-1 block w-full rounded-lg border border-neutral-200 px-3 py-2 text-sm" />
          </label>
          <div className="flex gap-2 mb-3">
            <input value={newListName} onChange={(event) => setNewListName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && void createList()} placeholder="New list name" className="min-w-0 flex-1 px-3 py-2 border border-neutral-200 rounded-lg text-sm" />
            <button onClick={createList} disabled={busy || !newListName.trim()} title="Create Contact" className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"><Plus size={16} />Create Contact</button>
          </div>
          <button onClick={() => void createListFromFiltered()} disabled={busy || loading || !newListName.trim() || total === 0} className="mb-5 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-primary-200 bg-primary-50 px-3 py-2 text-sm font-medium text-primary-700 disabled:opacity-50"><FolderPlus size={16} />Create list from filtered contacts</button>
          <div className="flex gap-2 mb-5">
            <select value={targetList} onChange={(event) => setTargetList(event.target.value)} className="min-w-0 flex-1 px-3 py-2 border border-neutral-200 rounded-lg bg-white text-sm">
              <option value="">Choose a list</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}
            </select>
            <button onClick={addSelectedToList} disabled={busy || selected.size === 0 || !targetList} title="Add selected contacts" aria-label="Add selected contacts" className="p-2.5 border border-neutral-200 rounded-lg disabled:opacity-50"><FolderPlus size={18} /></button>
          </div>
          {busy && <p className="text-xs text-neutral-500 mb-3 flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Working...</p>}
          <button type="button" onClick={() => setSection("lists")} className="inline-flex items-center gap-2 text-sm font-medium text-primary-700 hover:text-primary-800">
            <Layers3 size={15} /> Manage {lists.length.toLocaleString()} saved lists
          </button>
        </aside>
      </section>}

      {section === "lists" && <section aria-label="Saved email lists" className="saved-lists-surface space-y-4 bg-white">
        <div>
          <h2 className="text-xl font-semibold">Saved lists</h2>
          <p className="mt-1 text-sm text-neutral-500">Custom contact groups with independent message and reminder workflows.</p>
        </div>
        {lists.map((list) => {
          const isExpanded = expandedLists.has(list.id);
          const rows = listContacts[list.id] ?? [];
          const sentCount = rows.filter((contact) => contact.last_sent_at).length;
          const repliedCount = rows.filter((contact) => contact.replied_at).length;
          const suppressedCount = rows.filter((contact) => contact.suppressed_at).length;
          const visibleSourceContacts = listAddSourceContacts.filter((contact) =>
            contact.email.toLowerCase().includes(listAddSearch.trim().toLowerCase()),
          );
          return <article key={list.id} className="overflow-hidden rounded-xl border border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900">
            <div className="flex flex-col gap-4 p-4 sm:p-5 lg:flex-row lg:items-center">
              <button type="button" onClick={() => toggleSavedList(list.id)} aria-expanded={isExpanded} className="flex min-w-0 flex-1 items-start gap-3 text-left">
                <span className="mt-0.5 rounded-lg bg-primary-50 p-2 text-primary-700 dark:bg-primary-950 dark:text-primary-300"><Mail size={18} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-base font-semibold text-neutral-900 dark:text-neutral-100">{list.name}</span>
                  <span className="mt-1 block text-sm text-neutral-500 dark:text-neutral-400">{list.description || "Uncategorized"} · Created {new Date(list.created_at).toLocaleDateString()}</span>
                </span>
                {isExpanded ? <ChevronUp size={18} className="mt-1 shrink-0 text-neutral-500" /> : <ChevronDown size={18} className="mt-1 shrink-0 text-neutral-500" />}
              </button>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:min-w-[370px]">
                <div className="rounded-lg border border-neutral-200 bg-white px-3 py-2 dark:border-neutral-700"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Contacts</p><p className="mt-1 font-semibold text-neutral-900 dark:text-neutral-100">{listContactCounts[list.id] === undefined ? "Loading…" : listContactCounts[list.id].toLocaleString()}</p></div>
                <div className="rounded-lg border border-neutral-200 bg-white px-3 py-2 dark:border-neutral-700"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Sent</p><p className="mt-1 font-semibold text-neutral-900 dark:text-neutral-100">{isExpanded ? sentCount.toLocaleString() : "—"}</p></div>
                <div className="col-span-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 sm:col-span-1 dark:border-neutral-700"><p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">Delivery</p><p className="mt-1 text-xs font-medium text-neutral-700 dark:text-neutral-300">{isExpanded ? `${repliedCount} replied · ${suppressedCount} suppressed` : "Expand for activity"}</p></div>
              </div>
              <div className="flex flex-wrap gap-2 lg:justify-end">
                <button type="button" onClick={() => {
                  setAddingEmailsToListId((current) => current === list.id ? null : list.id);
                  setExpandedLists((current) => new Set(current).add(list.id));
                  setListAddSource("");
                  setListAddSourceContacts([]);
                  setListAddSelected(new Set());
                }} aria-expanded={addingEmailsToListId === list.id} className="inline-flex items-center justify-center gap-2 rounded-lg border border-primary-200 bg-primary-50 px-3 py-2.5 text-sm font-semibold text-primary-700 hover:border-primary-300 dark:border-primary-900 dark:bg-primary-950 dark:text-primary-300">
                  <Plus size={15} />{addingEmailsToListId === list.id ? "Close Add Emails" : "Add Emails"}
                </button>
                <button type="button" onClick={() => startEditingList(list)} title={`Edit ${list.name}`} aria-label={`Edit ${list.name}`} className="rounded-lg border border-neutral-200 p-2.5 text-neutral-600 hover:border-primary-300 hover:text-primary-700 dark:border-neutral-700 dark:text-neutral-300"><Edit2 size={16} /></button>
                <button type="button" onClick={() => void startListCampaign(list)} disabled={openingAction !== null} className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
                  {openingAction === `message-${list.id}` ? <Loader2 size={15} className="animate-spin" /> : <MessageSquare size={15} />}Send Message
                </button>
                <button type="button" onClick={() => void startListReminder(list)} disabled={openingAction !== null} className="inline-flex items-center justify-center gap-2 rounded-lg border border-neutral-200 px-3 py-2.5 text-sm font-semibold text-primary-700 hover:border-primary-300 disabled:opacity-50 dark:border-neutral-700 dark:text-primary-300">
                  {openingAction === `reminder-${list.id}` ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}Send Reminder
                </button>
                <button type="button" onClick={() => void deleteList(list.id)} title={`Delete ${list.name}`} aria-label={`Delete ${list.name}`} className="rounded-lg border border-neutral-200 p-2.5 text-neutral-500 hover:bg-red-50 hover:text-red-600 dark:border-neutral-700 dark:text-neutral-300"><Trash2 size={16} /></button>
              </div>
            </div>
            {isExpanded && <div className="border-t border-neutral-200 px-4 py-4 sm:px-5 dark:border-neutral-700">
              {editingListId === list.id && <section aria-label={`Edit ${list.name}`} className="mb-4 rounded-lg border border-neutral-200 bg-white p-4 dark:border-neutral-700">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-xs font-medium text-neutral-700 dark:text-neutral-200">List name
                    <input value={editingListName} onChange={(event) => setEditingListName(event.target.value)} maxLength={120} className="mt-1 block w-full rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100" />
                  </label>
                  <label className="text-xs font-medium text-neutral-700 dark:text-neutral-200">Category
                    <input value={editingListCategory} onChange={(event) => setEditingListCategory(event.target.value)} maxLength={120} className="mt-1 block w-full rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100" />
                  </label>
                </div>
                <div className="mt-3 flex gap-2">
                  <button type="button" onClick={() => void saveListDetails(list.id)} disabled={busy || !editingListName.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"><Check size={15} />Save changes</button>
                  <button type="button" onClick={() => setEditingListId(null)} disabled={busy} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium text-neutral-700 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-200"><X size={15} />Cancel</button>
                </div>
              </section>}
              {addingEmailsToListId === list.id && <section aria-label={`Add emails to ${list.name}`} className="mb-4 rounded-lg border border-neutral-200 bg-white p-4 dark:border-neutral-700">
                <h3 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Add emails to {list.name}</h3>
                <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-300">Choose individual contacts from a saved list or valid email batch, or paste addresses manually. Existing memberships are skipped.</p>
                <div className="mt-4 grid gap-4 lg:grid-cols-2">
                  <div className="min-w-0 rounded-lg border border-neutral-200 bg-white p-3 dark:border-neutral-700 dark:bg-neutral-900">
                    <h4 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Select from saved contacts or batches</h4>
                    <label className="mt-3 block text-xs font-medium text-neutral-700 dark:text-neutral-200">Source
                      <select value={listAddSource} onChange={(event) => void loadListAddSource(event.target.value)} className="mt-1.5 w-full min-w-0 rounded-lg border border-neutral-200 bg-white px-3 py-2.5 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100">
                        <option value="">Choose a batch or saved list</option>
                        <optgroup label="Valid email batches">
                          {runs.map((run) => <option key={run.id} value={`batch:${run.id}`}>{run.batch_label || run.domain || "Email batch"} ({run.total_emails.toLocaleString()} emails)</option>)}
                        </optgroup>
                        <optgroup label="Saved lists">
                          {lists.map((sourceList) => <option key={sourceList.id} value={`list:${sourceList.id}`}>{sourceList.name} ({listContactCounts[sourceList.id] === undefined ? "count loading" : `${listContactCounts[sourceList.id].toLocaleString()} emails`})</option>)}
                        </optgroup>
                      </select>
                    </label>
                    {listAddSource && <div className="mt-3">
                      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                        <input value={listAddSearch} onChange={(event) => setListAddSearch(event.target.value)} placeholder="Filter source emails" aria-label="Filter source emails" className="min-w-0 rounded-lg border border-neutral-200 px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100" />
                        <div className="flex gap-2">
                          <input type="number" min={1} max={visibleSourceContacts.length} value={listAddSelectionCount} onChange={(event) => setListAddSelectionCount(event.target.value)} aria-label="Number of source contacts to select" placeholder="Count" className="w-24 min-w-0 rounded-lg border border-neutral-200 px-2 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100" />
                          <button type="button" onClick={selectListAddCount} disabled={listAddSourceLoading || visibleSourceContacts.length === 0} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-200">Select count</button>
                        </div>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500 dark:text-neutral-400">
                        <span>{listAddSelected.size.toLocaleString()} selected · {visibleSourceContacts.length.toLocaleString()} matching</span>
                        <button type="button" onClick={() => setListAddSelected(new Set(visibleSourceContacts.map((contact) => contact.id)))} disabled={listAddSourceLoading || visibleSourceContacts.length === 0} className="font-medium text-primary-700 hover:underline disabled:opacity-50 dark:text-primary-300">Select all matching</button>
                      </div>
                      <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-lg border border-neutral-200 p-2 dark:border-neutral-700">
                        {listAddSourceLoading
                          ? <p className="p-3 text-sm text-neutral-500 dark:text-neutral-400">Loading source contacts…</p>
                          : visibleSourceContacts.length === 0
                            ? <p className="p-3 text-sm text-neutral-500 dark:text-neutral-400">No source contacts match this filter.</p>
                            : visibleSourceContacts.map((contact) => <label key={contact.id} className="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-neutral-50 dark:hover:bg-neutral-800">
                              <input type="checkbox" checked={listAddSelected.has(contact.id)} onChange={() => toggleListAddContact(contact.id)} />
                              <span className="min-w-0 break-all font-mono text-neutral-800 dark:text-neutral-100">{contact.email}</span>
                            </label>)}
                      </div>
                      <button type="button" onClick={() => void addSelectedEmailsToList(list.id)} disabled={busy || listAddSelected.size === 0} className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2.5 text-sm font-semibold text-white disabled:opacity-50">
                        {busy ? <Loader2 size={15} className="animate-spin" /> : <FolderPlus size={15} />}Add {listAddSelected.size.toLocaleString()} selected
                      </button>
                    </div>}
                  </div>
                  <div className="min-w-0 rounded-lg border border-neutral-200 bg-white p-3 dark:border-neutral-700 dark:bg-neutral-900">
                    <h4 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">Paste email addresses</h4>
                    <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">Separate addresses with commas, semicolons, spaces, or new lines.</p>
                    <textarea value={manualListEmails} onChange={(event) => setManualListEmails(event.target.value)} rows={7} aria-label={`Email addresses to add to ${list.name}`} placeholder={"name@example.com, another@example.com"} className="mt-3 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100" />
                    <button type="button" onClick={() => void addManualEmailsToList(list.id)} disabled={busy || !manualListEmails.trim()} className="mt-2 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-primary-300 bg-white px-3 py-2.5 text-sm font-semibold text-primary-700 disabled:opacity-50 dark:border-primary-800 dark:bg-neutral-900 dark:text-primary-300">
                      {busy ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}Add pasted emails
                    </button>
                  </div>
                </div>
              </section>}
              {loadingLists.has(list.id)
                ? <NetvantagePreloader statusText="Loading saved-list contacts..." />
                : rows.length === 0
                  ? <p className="py-5 text-sm text-neutral-500">This list is empty. Use Add Emails to populate it.</p>
                  : <div className="overflow-x-auto">
                    <table className="w-full min-w-[650px] text-left text-sm">
                      <thead className="text-xs text-neutral-500"><tr><th className="pb-2 pr-3">Select</th><th className="pb-2 pr-3">Email</th><th className="pb-2 pr-3">Domain</th><th className="pb-2 pr-3">Scraped</th><th className="pb-2 pr-3">Delivery</th><th className="pb-2">Action</th></tr></thead>
                      <tbody className="divide-y divide-neutral-100">
                        {rows.map((contact) => <tr key={contact.id}>
                          <td className="py-2 pr-3"><input aria-label={`Select ${contact.email}`} type="checkbox" checked={selected.has(contact.id)} onChange={() => toggleContact(contact.id)} /></td>
                          <td className="break-all py-2 pr-3 font-mono text-neutral-800 dark:text-neutral-100">{contact.email}</td>
                          <td className="py-2 pr-3 text-neutral-600 dark:text-neutral-300">{contact.domain ?? "-"}</td>
                          <td className="whitespace-nowrap py-2 pr-3 text-neutral-600 dark:text-neutral-300">{new Date(contact.last_seen_at).toLocaleDateString()}</td>
                          <td className="py-2 pr-3 text-xs text-neutral-700 dark:text-neutral-300">{contact.replied_at ? "Replied" : contact.suppressed_at ? "Suppressed" : contact.last_sent_at ? "Previously sent" : "Not sent"}</td>
                          <td className="py-2"><button type="button" onClick={() => void removeContactFromList(list.id, contact)} title={`Remove ${contact.email} from this list`} aria-label={`Remove ${contact.email} from ${list.name}`} disabled={busy} className="rounded p-1 text-neutral-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-50 dark:text-neutral-300"><Trash2 size={15} /></button></td>
                        </tr>)}
                      </tbody>
                    </table>
                    <p className="mt-3 text-xs text-neutral-500 dark:text-neutral-400">{rows.length.toLocaleString()} contacts in this saved list. Sending messages or reminders does not remove list members.</p>
                  </div>}
            </div>}
          </article>;
        })}
        {lists.length === 0 && <p className="rounded-xl border border-dashed border-neutral-300 bg-white p-10 text-center text-sm text-neutral-500">No saved lists yet. Use View All to create a list from selected or filtered contacts.</p>}
      </section>}

      {assignmentRun && <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/50 px-4 py-6" onClick={() => !busy && setAssignmentRun(null)}>
        <section role="dialog" aria-modal="true" aria-labelledby="batch-list-assignment-title" className="w-full max-w-lg rounded-2xl border border-neutral-200 bg-white p-5 shadow-2xl sm:p-6" onClick={(event) => event.stopPropagation()}>
          <h2 id="batch-list-assignment-title" className="text-xl font-semibold text-neutral-900">Save this batch to a contact list</h2>
          <p className="mt-2 text-sm text-neutral-600">“{assignmentRun.batch_label || assignmentRun.domain}” must be linked to a saved list before opening the message composer.</p>
          <div className="mt-5 flex flex-wrap gap-2" role="radiogroup" aria-label="Contact list destination">
            <button type="button" role="radio" aria-checked={!assignmentCreatesList} onClick={() => setAssignmentCreatesList(false)} className={`rounded-lg border px-3 py-2 text-sm font-medium ${!assignmentCreatesList ? "border-primary-400 bg-primary-50 text-primary-800" : "border-neutral-200 text-neutral-600"}`}>Existing list</button>
            <button type="button" role="radio" aria-checked={assignmentCreatesList} onClick={() => setAssignmentCreatesList(true)} className={`rounded-lg border px-3 py-2 text-sm font-medium ${assignmentCreatesList ? "border-primary-400 bg-primary-50 text-primary-800" : "border-neutral-200 text-neutral-600"}`}>Create new list</button>
          </div>
          {!assignmentCreatesList ? (
            <label className="mt-4 block text-sm font-medium text-neutral-800">Saved contact list
              <select value={assignmentListId} onChange={(event) => setAssignmentListId(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                <option value="">Choose a list</option>
                {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`}){list.description ? ` · ${list.description}` : ""}</option>)}
              </select>
            </label>
          ) : <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="block text-sm font-medium text-neutral-800">List name
              <input value={assignmentNewListName} onChange={(event) => setAssignmentNewListName(event.target.value)} maxLength={120} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" placeholder="e.g. Fashion prospects" />
            </label>
            <label className="block text-sm font-medium text-neutral-800">Category
              <input value={assignmentNewListCategory} onChange={(event) => setAssignmentNewListCategory(event.target.value)} maxLength={120} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" placeholder="General" />
            </label>
          </div>}
          {error && <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <p className="mt-3 text-xs text-neutral-500">All saved email contacts from this batch will be linked. No contacts or existing lists are deleted.</p>
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" onClick={() => setAssignmentRun(null)} disabled={busy} className="rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium text-neutral-700 disabled:opacity-50">Cancel</button>
            <button type="button" onClick={() => void saveBatchAssignment()} disabled={busy || (!assignmentCreatesList && !assignmentListId) || (assignmentCreatesList && !assignmentNewListName.trim())} className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
              {busy ? <Loader2 size={16} className="animate-spin" /> : <FolderPlus size={16} />}Save batch to list
            </button>
          </div>
        </section>
      </div>}

      {reminderRun && <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/50 px-4 py-6" onClick={() => openingAction === null && setReminderRun(null)}>
        <section role="dialog" aria-modal="true" aria-labelledby="batch-reminder-title" className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-2xl" onClick={(event) => event.stopPropagation()}>
          <header className="border-b border-neutral-200 p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-primary-700">Reminder workspace</p>
            <h2 id="batch-reminder-title" className="mt-1 text-xl font-semibold text-neutral-900">Prepare a reminder email</h2>
            <p className="mt-1 text-sm text-neutral-600">{reminderRun.batch_label || reminderRun.domain}</p>
          </header>
          <div className="min-h-0 space-y-4 overflow-y-auto p-5">
            <label className="block text-sm font-medium text-neutral-800">Target audience
              <select value={reminderAudience} onChange={(event) => setReminderAudience(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                <option value="batch">All contacts from this scrape batch</option>
                {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}
              </select>
            </label>
            <section className="rounded-xl border border-neutral-200 bg-neutral-50 p-4">
              <label className="block text-sm font-medium text-neutral-800">Find a saved reminder message
                <input value={reminderTemplateSearch} onChange={(event) => setReminderTemplateSearch(event.target.value)} placeholder="Filter saved messages by subject" className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5 text-sm" />
              </label>
              <label className="mt-3 block text-sm font-medium text-neutral-800">Saved reminder message
                <select value={reminderTemplateId} onChange={(event) => {
                  const templateId = event.target.value;
                  setReminderTemplateId(templateId);
                  const template = reminderTemplates.find((item) => item.id === templateId);
                  if (template) {
                    setReminderSubject(template.subject);
                    setReminderBody(template.body);
                  }
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">Write a new reminder</option>
                  {reminderTemplates.filter((template) => template.subject.toLowerCase().includes(reminderTemplateSearch.trim().toLowerCase()))
                    .map((template) => <option key={template.id} value={template.id}>{template.subject}</option>)}
                </select>
              </label>
            </section>
            <label className="block text-sm font-medium text-neutral-800">Reminder subject
              <input value={reminderSubject} onChange={(event) => { setReminderTemplateId(""); setReminderSubject(event.target.value); }} maxLength={200} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" placeholder="A quick follow-up" />
            </label>
            <label className="block text-sm font-medium text-neutral-800">Reminder message
              <textarea value={reminderBody} onChange={(event) => { setReminderTemplateId(""); setReminderBody(event.target.value); }} rows={7} maxLength={20000} className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" placeholder="Draft a professional follow-up message" />
            </label>
            <button type="button" onClick={() => void saveReminderTemplate()} disabled={savingReminderTemplate || !reminderSubject.trim() || !reminderBody.trim()} className="inline-flex items-center gap-2 rounded-lg border border-primary-200 bg-primary-50 px-3 py-2 text-sm font-semibold text-primary-800 disabled:opacity-50">
              {savingReminderTemplate ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}Save reminder for reuse
            </button>
            {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <p className="text-xs text-neutral-500">Continue opens the existing Messages composer, where SMTP settings, eligible contacts, and final delivery are reviewed before sending.</p>
          </div>
          <footer className="flex flex-col-reverse gap-2 border-t border-neutral-200 p-5 sm:flex-row sm:justify-end">
            <button type="button" onClick={() => setReminderRun(null)} disabled={openingAction !== null} className="rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium text-neutral-700 disabled:opacity-50">Cancel</button>
            <button type="button" onClick={() => void continueBatchReminder()} disabled={openingAction !== null || !reminderSubject.trim() || !reminderBody.trim() || (reminderAudience !== "batch" && !lists.some((list) => list.id === reminderAudience))} className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
              {openingAction === `reminder-${reminderRun.id}` ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}Continue to reminder composer
            </button>
          </footer>
        </section>
      </div>}
    </div>
  );
}