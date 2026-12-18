import { describe, expect, it, vi } from "vitest";
import {
  createOpenAlexProvider, fakeLimitDoi, getOpenAlexProvider, OpenAlexLimitError, OpenAlexProviderError,
} from "../../src/server/adapters/openalex";
import { RollingRequestLimiter } from "../../src/server/adapters/pubmed/limiter";

const config = { baseUrl: new URL("https://openalex.example/"), timeoutMs: 5000, requestsPerSecond: 5 };

function provider(request: typeof fetch, pause = vi.fn<(milliseconds: number, signal?: AbortSignal) => Promise<unknown>>(async () => undefined)) {
  return { pause, openAlex: createOpenAlexProvider(config, request, new RollingRequestLimiter(1000), pause) };
}

const calledUrl = (request: ReturnType<typeof vi.fn<typeof fetch>>, call = 0) => new URL(String(request.mock.calls[call][0]));

const rawWork = {
  id: "https://openalex.org/W2000000001",
  doi: "https://doi.org/10.5555/Reader.Upper.Case",
  title: "  Troponin and incident heart failure in older adults ",
  publication_year: 2022,
  ids: { openalex: "https://openalex.org/W2000000001", pmid: "https://pubmed.ncbi.nlm.nih.gov/990000001" },
  primary_location: { source: { display_name: "Journal of Example Cardiology" } },
  authorships: [{ author: { display_name: "Alex Example" } }, { author: { display_name: "Robin Sample" } }],
  // Keys out of order, one word at two positions.
  abstract_inverted_index: { levels: [2, 6], Higher: [0], troponin: [1], were: [3], lower: [5], "and": [4] },
};

describe("OpenAlex adapter", () => {
  it("looks a work up by DOI, keeping the slashes and encoding the rest", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({
      id: "https://openalex.org/W9300000001",
      referenced_works: ["https://openalex.org/W1", "https://openalex.org/W22", "https://openalex.org/W22", "not an id"],
    }));
    const { openAlex } = provider(request);

    await expect(openAlex.references({ doi: "https://doi.org/10.5555/S0140-EXAMPLE(12)60312-2#x", pmid: "123" }))
      .resolves.toEqual({ id: "W9300000001", references: ["W1", "W22"] });
    const url = calledUrl(request);
    expect(url.origin).toBe("https://openalex.example");
    expect(url.pathname).toBe("/works/doi:10.5555/s0140-example(12)60312-2%23x");
    expect(url.searchParams.get("select")).toBe("id,referenced_works");
  });

  it("looks a work up by PMID when there is no DOI, and asks nothing without either", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ id: "https://openalex.org/W5", referenced_works: [] }));
    const { openAlex } = provider(request);

    await expect(openAlex.references({ doi: null, pmid: "PMID: 0990000007" })).resolves.toEqual({ id: "W5", references: [] });
    expect(calledUrl(request).pathname).toBe("/works/pmid:990000007");
    await expect(openAlex.references({})).resolves.toBeNull();
    await expect(openAlex.references({ doi: "not a doi", pmid: "abc" })).resolves.toBeNull();
    await expect(openAlex.references({ doi: "10.5555/../works" })).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("answers null for a work OpenAlex does not have", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response("{}", { status: 404 }));
    await expect(provider(request).openAlex.references({ pmid: "990000009" })).resolves.toBeNull();
  });

  it("asks for works in groups of at most 100, joined by a bar", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({ results: [] }));
    const { openAlex } = provider(request);
    const ids = Array.from({ length: 250 }, (_, index) => `https://openalex.org/W${3_000_000_000 + index}`);

    await expect(openAlex.works([...ids, ids[0], "bad"])).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(3);
    const groups = request.mock.calls.map((_, call) => calledUrl(request, call));
    expect(groups.map((url) => url.pathname)).toEqual(["/works", "/works", "/works"]);
    expect(groups.map((url) => url.searchParams.get("filter")!.replace(/^openalex_id:/, "").split("|").length)).toEqual([100, 100, 50]);
    expect(groups[0].searchParams.get("filter")).toMatch(/^openalex_id:W3000000000\|W3000000001\|/);
    expect(groups[0].searchParams.get("per_page")).toBe("100");
    expect(groups[0].searchParams.get("select")).toBe("id,ids,doi,title,publication_year,primary_location,authorships,abstract_inverted_index");
    await openAlex.works([]);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("reads ids, PMID, DOI and details, and rebuilds the abstract in word order", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json({
      results: [rawWork, { id: "https://openalex.org/W7", title: null, abstract_inverted_index: null, authorships: [] }, { title: "no id" }],
    }));
    await expect(provider(request).openAlex.works(["W2000000001", "W7"])).resolves.toEqual([
      {
        id: "W2000000001", pmid: "990000001", doi: "10.5555/reader.upper.case",
        title: "Troponin and incident heart failure in older adults", year: 2022,
        journal: "Journal of Example Cardiology", firstAuthor: "Alex Example",
        abstract: "Higher troponin levels were and lower levels",
      },
      { id: "W7", pmid: null, doi: null, title: null, year: null, journal: null, firstAuthor: null, abstract: null },
    ]);
  });

  it("waits as asked after a 429 and tries again", async () => {
    const request = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(null, { status: 429, headers: { "retry-after": "1", "x-ratelimit-remaining-usd": "0.05" } }))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => Response.json({ id: "https://openalex.org/W5", referenced_works: [] }));
    const { openAlex, pause } = provider(request);

    await expect(openAlex.references({ pmid: "1" })).resolves.toEqual({ id: "W5", references: [] });
    expect(request).toHaveBeenCalledTimes(3);
    expect(pause.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([1000, 2000]);
  });

  it("gives up after three retries with a short message", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response("secret body", { status: 500 }));
    const { openAlex, pause } = provider(request);
    const failure = openAlex.works(["W2000000001"]);
    await expect(failure).rejects.toThrow("OpenAlex returned HTTP 500.");
    await expect(failure).rejects.not.toBeInstanceOf(OpenAlexLimitError);
    expect(request).toHaveBeenCalledTimes(4);
    expect(pause).toHaveBeenCalledTimes(3);
  });

  it("stops at once when OpenAlex asks for a long wait or the allowance is used up", async () => {
    for (const headers of [[["retry-after", "3600"]], [["x-ratelimit-remaining-usd", "0"]], [["x-ratelimit-remaining-usd", "0.0000"]]] as [string, string][][]) {
      const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers }));
      const { openAlex, pause } = provider(request);
      const failure = openAlex.references({ doi: "10.5555/reader.project.1" });
      await expect(failure).rejects.toBeInstanceOf(OpenAlexLimitError);
      await expect(failure).rejects.toThrow("OpenAlex's daily allowance is used up. Try again tomorrow.");
      expect(request).toHaveBeenCalledTimes(1);
      expect(pause).not.toHaveBeenCalled();
    }
  });

  it("does not sleep through a long wait asked with a server error", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 503, headers: { "retry-after": "3600" } }));
    const { openAlex, pause } = provider(request);
    await expect(openAlex.works(["W2000000001"])).rejects.toBeInstanceOf(OpenAlexLimitError);
    expect(request).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });

  it("keeps a reply that reports the allowance spent by it", async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json(
      { id: "https://openalex.org/W5", referenced_works: [] },
      { headers: { "x-ratelimit-remaining-usd": "0" } },
    ));
    await expect(provider(request).openAlex.references({ pmid: "1" })).resolves.toEqual({ id: "W5", references: [] });
  });

  it("sends a generic User-Agent and nothing personal, and never puts the request in an error", async () => {
    const request = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => Response.json({ id: "https://openalex.org/W5", referenced_works: [] }))
      .mockImplementationOnce(async () => new Response("bad", { status: 400 }))
      .mockImplementationOnce(async () => new Response("not json"))
      .mockImplementationOnce(async () => { throw new TypeError("fetch failed https://openalex.example/works?filter=openalex_id:W2000000001"); });
    const { openAlex } = provider(request);
    await openAlex.references({ doi: "10.5555/reader.project.1" });

    const url = calledUrl(request);
    const init = request.mock.calls[0][1];
    const headers = new Headers(init?.headers);
    expect(headers.get("user-agent")).toBe("ManuscriptReader/1.0");
    expect([...headers.keys()].sort()).toEqual(["accept", "user-agent"]);
    expect([...url.searchParams.keys()]).toEqual(["select"]);
    expect(String(url)).not.toMatch(/mailto|email|api_key|@/i);
    expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });

    for (const expected of ["OpenAlex returned HTTP 400.", "OpenAlex could not complete the request.", "OpenAlex could not complete the request."]) {
      const error = await openAlex.works(["W2000000001"]).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OpenAlexProviderError);
      expect((error as Error).message).toBe(expected);
    }
  });

  it("chooses the fake from the environment and the live provider otherwise", () => {
    expect(getOpenAlexProvider({ REFERENCES_PROVIDER: "fake" })).not.toBeNull();
    expect(getOpenAlexProvider({ OPENALEX_PROVIDER: "fake", REFERENCES_PROVIDER: "live" })).not.toBeNull();
    expect(getOpenAlexProvider({})).not.toBeNull();
    expect(() => getOpenAlexProvider({ OPENALEX_PROVIDER: "other" })).toThrow("OPENALEX_PROVIDER must be live or fake.");
    expect(() => getOpenAlexProvider({ OPENALEX_BASE_URL: "http://openalex.example/" })).toThrow(/OPENALEX_BASE_URL/);
    expect(() => getOpenAlexProvider({ OPENALEX_REQUESTS_PER_SECOND: "0" })).toThrow(/OPENALEX_REQUESTS_PER_SECOND/);
    expect(() => getOpenAlexProvider({ OPENALEX_TIMEOUT_MS: "soon" })).toThrow(/OPENALEX_TIMEOUT_MS/);
  });
});

describe("OpenAlex fake", () => {
  const fake = getOpenAlexProvider({ REFERENCES_PROVIDER: "fake" })!;

  it("answers the project works from the fixtures", async () => {
    await expect(fake.references({ doi: "https://doi.org/10.5555/READER.PROJECT.1" })).resolves.toEqual({
      id: "W9000000001", references: ["W9100000001", "W9100000002", "W9100000003", "W9100000004", "W9199999999"],
    });
    await expect(fake.references({ pmid: "990000002" })).resolves.toEqual({
      id: "W9000000002", references: ["W9100000001", "W9100000002", "W9100000005"],
    });
    await expect(fake.references({ doi: "10.5555/reader.project.3", pmid: "990000003" })).resolves.toEqual({
      id: "W9000000003", references: ["W9100000001", "W9100000003", "W9100000006", "W9100000007", "W9000000001"],
    });
    await expect(fake.references({ doi: "10.5555/reader.project.4" })).resolves.toEqual({ id: "W9000000004", references: [] });
    await expect(fake.references({ doi: "10.5555/unknown" })).resolves.toBeNull();
    await expect(fake.references({})).resolves.toBeNull();
  });

  it("returns the referenced works it has, with their gaps", async () => {
    const works = await fake.works(["W9100000002", "https://openalex.org/W9100000003", "W9100000004", "W9100000005", "W9100000006", "W9100000007", "W9199999999"]);
    const byId = new Map(works.map((work) => [work.id, work]));
    expect([...byId.keys()].sort()).toEqual(["W9100000002", "W9100000003", "W9100000004", "W9100000005", "W9100000006", "W9100000007"]);
    expect(byId.get("W9100000002")).toMatchObject({
      doi: "10.5555/reader.fixture.beta", pmid: null, title: "Beta fixture trial of blood pressure targets",
      abstract: "Lower blood pressure targets lowered events and lower targets were well tolerated in the trial.",
    });
    expect(byId.get("W9100000003")).toMatchObject({ doi: null, pmid: null });
    expect(byId.get("W9100000004")).toMatchObject({ abstract: null, pmid: "991000004" });
    expect(byId.get("W9100000005")).toMatchObject({ pmid: "991000005", doi: "10.5555/reader.ref.5" });
    expect(byId.get("W9100000006")).toMatchObject({ pmid: "991000005", doi: "10.5555/reader.ref.5" });
    expect(byId.get("W9100000007")?.doi).toBe("10.5555/reader.ref.7");
  });

  it("can act out a used-up allowance", async () => {
    await expect(fake.references({ doi: fakeLimitDoi })).rejects.toBeInstanceOf(OpenAlexLimitError);
  });
});
