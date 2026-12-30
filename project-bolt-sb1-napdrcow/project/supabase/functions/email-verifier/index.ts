const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const addressPattern = /^(?=.{1,254}$)(?=.{1,64}@)[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const disposableDomains = new Set([
  "10minutemail.com",
  "dispostable.com",
  "fakeinbox.com",
  "getnada.com",
  "guerrillamail.com",
  "maildrop.cc",
  "mailinator.com",
  "mintemail.com",
  "sharklasers.com",
  "temp-mail.org",
  "tempmail.com",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
]);
const roleBasedPrefixes = new Set([
  "abuse", "admin", "billing", "contact", "hr", "info", "noreply", "no-reply",
  "office", "postmaster", "sales", "support", "team", "webmaster",
]);

function classifyAddress(email: string): string[] {
  const [localPart, domain] = email.toLowerCase().split("@");
  const flags: string[] = [];
  if ([...disposableDomains].some((knownDomain) => domain === knownDomain || domain.endsWith(`.${knownDomain}`))) {
    flags.push("[Disposable]");
  }
  const mailboxPrefix = localPart.split(/[.+]/, 1)[0];
  if (roleBasedPrefixes.has(mailboxPrefix)) flags.push("[Role-Based]");
  return flags;
}

interface VerificationResult {
  email: string;
  status: "mail_enabled" | "invalid" | "duplicate" | "check_failed";
  reason: string | null;
}

interface DomainCheck {
  status: "mail_enabled" | "invalid" | "check_failed";
  reason: string;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isDnsNotFound(error: unknown) {
  return error instanceof Error && error.name === "NotFound";
}

async function hasAddressRecord(domain: string, type: "A" | "AAAA") {
  try {
    return (await Deno.resolveDns(domain, type)).length > 0;
  } catch (error) {
    if (isDnsNotFound(error)) return false;
    throw error;
  }
}

async function checkMailRouting(domain: string): Promise<DomainCheck> {
  try {
    let hasMx = false;
    let hasNullMx = false;
    try {
      const mxRecords = await Deno.resolveDns(domain, "MX");
      hasNullMx = mxRecords.some((record) => record.exchange === ".");
      hasMx = mxRecords.length > 0;
    } catch (error) {
      if (!isDnsNotFound(error)) throw error;
    }

    if (hasNullMx) {
      return { status: "invalid", reason: "This domain explicitly does not accept email (Null MX)." };
    }
    if (hasMx) {
      return { status: "mail_enabled", reason: "The domain has MX records; individual mailbox delivery is not verified." };
    }

    const [hasIpv4, hasIpv6] = await Promise.all([
      hasAddressRecord(domain, "A"),
      hasAddressRecord(domain, "AAAA"),
    ]);
    if (hasIpv4 || hasIpv6) {
      return { status: "mail_enabled", reason: "The domain has no MX records but has an address record; individual mailbox delivery is not verified." };
    }
    return { status: "invalid", reason: "The domain has no MX or address records for email routing." };
  } catch {
    return { status: "check_failed", reason: "DNS lookup failed; try checking this domain again." };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    const payload = await req.json();
    if (!Array.isArray(payload?.emails) || payload.emails.length === 0 || payload.emails.length > 2000) {
      return jsonResponse({ error: "Provide between 1 and 2,000 email addresses." }, 400);
    }
    if (payload.emails.some((email: unknown) => typeof email !== "string" || email.length > 320)) {
      return jsonResponse({ error: "Each address must be text no longer than 320 characters." }, 400);
    }

    const seen = new Set<string>();
    const syntaxResults: VerificationResult[] = payload.emails.map((value: string) => {
      const email = value.trim();
      const normalized = email.toLowerCase();
      if (!addressPattern.test(normalized)) {
        return { email, status: "invalid", reason: "Address does not match the supported email syntax." };
      }
      if (seen.has(normalized)) {
        return { email, status: "duplicate", reason: "This address appeared earlier in the submitted batch." };
      }
      seen.add(normalized);
      return { email, status: "mail_enabled", reason: null };
    });

    const domains = [...new Set(syntaxResults
      .filter((result) => result.status === "mail_enabled")
      .map((result) => result.email.toLowerCase().split("@")[1]))];
    const domainChecks = new Map<string, DomainCheck>();
    let nextDomain = 0;
    await Promise.all(Array.from({ length: Math.min(20, domains.length) }, async () => {
      while (nextDomain < domains.length) {
        const domain = domains[nextDomain++];
        domainChecks.set(domain, await checkMailRouting(domain));
      }
    }));

    const results: VerificationResult[] = syntaxResults.map((result) => {
      if (result.reason === "Address does not match the supported email syntax.") return result;
      const check = result.status === "mail_enabled"
        ? domainChecks.get(result.email.toLowerCase().split("@")[1])
        : undefined;
      const reasonParts = [...classifyAddress(result.email), check?.reason ?? result.reason]
        .filter((part): part is string => Boolean(part));
      return {
        ...result,
        ...(check ?? {}),
        reason: reasonParts.length > 0 ? reasonParts.join(" ") : null,
      };
    });

    return jsonResponse({
      validationMode: "domain_routing",
      results,
      summary: {
        totalProcessed: results.length,
        mailEnabledCount: results.filter((result) => result.status === "mail_enabled").length,
        invalidCount: results.filter((result) => result.status === "invalid").length,
        duplicateCount: results.filter((result) => result.status === "duplicate").length,
        checkFailedCount: results.filter((result) => result.status === "check_failed").length,
      },
    });
  } catch {
    return jsonResponse({ error: "Could not process the submitted addresses." }, 400);
  }
});
