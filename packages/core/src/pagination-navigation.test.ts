import { describe, expect, it } from "vitest";
import {
  createUiCogs,
  fields,
  operation,
  pagination,
  resource,
  schema,
  type PageState,
  type TransportRequest,
  type TransportResponse,
} from "./index.js";

function deferredPage() {
  let resolve!: (response: TransportResponse<unknown>) => void;
  const promise = new Promise<TransportResponse<unknown>>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe("complete pagination state", () => {
  it.each(["page", "cursor"] as const)(
    "keeps accumulated records visible during a deferred %s request and its retry",
    async (mode) => {
      const numbered = mode === "page";
      const Tasks = resource({
        name: "tasks",
        url: "tasks",
        key: "id",
        schema: schema({ id: fields.Int({ required: true }) }),
        operations: { list: operation.list({ pagination: pagination[mode]() }) },
      });
      const requests: TransportRequest[] = [];
      const secondPage = deferredPage();
      const retryPage = deferredPage();
      const api = createUiCogs({
        resources: [Tasks],
        cachePolicy: "network-only",
        transport: {
          request: async (request) => {
            requests.push(request);
            if (requests.length === 2) return secondPage.promise;
            if (requests.length === 3) return retryPage.promise;
            return {
              status: 200,
              data: { results: [{ id: 4 }, { id: 3 }], count: 4, next: "older" },
            };
          },
        },
      });
      try {
        const tasks = api
          .resource(Tasks)
          .page(numbered ? { index: 1, size: 2 } : { size: 2 })
          .accumulate();
        const ids = () => tasks.all().map(({ id }) => id);
        const snapshots: number[][] = [];
        await tasks.load();
        const unsubscribe = tasks.subscribe(() => snapshots.push(ids()));
        try {
          expect(tasks.hasMore()).toBe(true);
          tasks.nextPage();
          expect(ids()).toEqual([4, 3]);
          expect(tasks.hasMore()).toBe(true);

          const pending = tasks.load();
          expect(tasks.loading).toBe(true);
          expect(tasks.hasMore()).toBe(true);
          expect(ids()).toEqual([4, 3]);

          const failure = expect(pending).rejects.toThrow();
          secondPage.resolve({ status: 503, data: {} });
          await failure;
          expect(tasks.loading).toBe(false);
          expect(tasks.error).toMatchObject({ kind: "server", status: 503 });
          expect(tasks.hasMore()).toBe(true);
          expect(ids()).toEqual([4, 3]);

          const retry = tasks.nextPage().load();
          expect(tasks.loading).toBe(true);
          expect(tasks.hasMore()).toBe(true);
          expect(ids()).toEqual([4, 3]);
          retryPage.resolve({
            status: 200,
            data: { results: [{ id: 3 }, { id: 2 }], count: 4, next: null },
          });
          await retry;
          expect(ids()).toEqual([4, 3, 2]);
          expect(tasks.hasMore()).toBe(false);
          expect(tasks.loading).toBe(false);
          expect(tasks.error).toBeUndefined();
          const lastPageInfo = tasks.pageInfo;
          tasks.nextPage();
          expect(tasks.pageInfo).toBe(lastPageInfo);
          expect(snapshots.every((ids) => ids[0] === 4 && ids[1] === 3)).toBe(true);
          expect(requests.map(({ query }) => query)).toEqual(
            numbered
              ? [
                  { page: 1, page_size: 2 },
                  { page: 2, page_size: 2 },
                  { page: 2, page_size: 2 },
                ]
              : [
                  { page_size: 2 },
                  { cursor: "older", page_size: 2 },
                  { cursor: "older", page_size: 2 },
                ],
          );
        } finally {
          unsubscribe();
        }
      } finally {
        api.dispose();
      }
    },
  );

  it("accumulates a cached page and clears the pending result when filters change", async () => {
    const Tasks = resource({
      name: "tasks",
      url: "tasks",
      key: "id",
      schema: schema({ id: fields.Int({ required: true }) }),
    });
    const requests: TransportRequest[] = [];
    const api = createUiCogs({
      resources: [Tasks],
      transport: {
        request: async (request) => {
          requests.push(request);
          return { status: 200, data: { results: [{ id: 4 }], next: true } };
        },
      },
    });
    try {
      const tasks = api.resource(Tasks).page({ index: 1, size: 1 });
      await tasks.load();
      tasks.nextPage();
      expect(tasks.all()).toEqual([]);
      expect(tasks.hasMore()).toBe(false);

      tasks.page({ index: 1, size: 1 }).accumulate();
      await tasks.load();
      expect(requests).toHaveLength(1);
      tasks.nextPage();
      expect(tasks.all()).toEqual([{ id: 4 }]);
      expect(tasks.hasMore()).toBe(true);

      tasks.filter({ text: "changed" });
      expect(tasks.all()).toEqual([]);
      expect(tasks.hasMore()).toBe(false);
    } finally {
      api.dispose();
    }
  });

  it("applies, replaces, and clears cursor tokens while preserving accumulation", async () => {
    const requests: TransportRequest[] = [];
    const Tasks = resource({
      name: "tasks",
      url: "tasks",
      key: "id",
      schema: schema({ id: fields.Int({ required: true }) }),
      operations: { list: operation.list({ pagination: pagination.cursor() }) },
    });
    const api = createUiCogs({
      resources: [Tasks],
      cachePolicy: "network-only",
      transport: {
        request: async (request) => {
          requests.push(request);
          const second = request.query?.cursor === "next";
          return {
            status: 200,
            data: {
              results: [{ id: second ? 2 : 1 }],
              next: second ? null : "next",
              previous: second ? "first" : null,
            },
          };
        },
      },
    });
    try {
      const tasks = api.resource(Tasks).accumulate();
      await tasks.load();
      expect(requests.at(-1)?.query).toEqual({ page_size: 25 });
      const state = Object.freeze({ size: 1 });
      expect(tasks.page(state)).toBe(tasks);
      await tasks.load();
      expect(tasks.pageInfo).not.toHaveProperty("index");
      expect(() => tasks.page({ index: 1, size: 1 })).toThrow("does not accept an index");
      expect(() =>
        tasks.page({ index: 1, size: 1, token: "next" } as unknown as PageState),
      ).toThrow("does not accept an index");
      await tasks.nextPage().load();
      expect(requests.at(-1)?.query).toEqual({ cursor: "next", page_size: 1 });
      expect(tasks.all().map(({ id }) => id)).toEqual([1, 2]);
      await tasks.previousPage().load();
      expect(requests.at(-1)?.query).toEqual({ cursor: "first", page_size: 1 });
      await tasks.page({ size: 1, token: "next" }).load();
      expect(requests.at(-1)?.query?.cursor).toBe("next");
      await tasks.page(state).load();
      expect(requests.at(-1)?.query).toEqual({ page_size: 1 });
      expect(tasks.all().map(({ id }) => id)).toEqual([1, 2]);
      expect(state).toEqual({ size: 1 });
      await tasks.nextPage().load();
      await tasks.filter({}).load();
      expect(requests.at(-1)?.query).toEqual({ page_size: 1 });
      expect(tasks.all().map(({ id }) => id)).toEqual([1]);
      await tasks.reset().load();
      expect(requests.at(-1)?.query).toEqual({ page_size: 1 });
    } finally {
      api.dispose();
    }
  });

  it("rejects cursor arguments for numbered collections without changing their position", async () => {
    const Tasks = resource({
      name: "tasks",
      url: "tasks",
      key: "id",
      schema: schema({ id: fields.Int({ required: true }) }),
    });
    const requests: TransportRequest[] = [];
    const api = createUiCogs({
      resources: [Tasks],
      transport: {
        request: async (request) => {
          requests.push(request);
          return { status: 200, data: { results: [], next: null } };
        },
      },
    });
    try {
      const tasks = api.resource(Tasks).page({ index: 3, size: 10 });
      expect(() => tasks.page({ size: 10 })).toThrow("requires an index");
      expect(() => tasks.page({ size: 10, token: "next" })).toThrow("requires an index");
      expect(() =>
        tasks.page({ index: 4, size: 10, token: "next" } as unknown as PageState),
      ).toThrow("does not accept a token");
      expect(requests).toHaveLength(0);
      await tasks.load();
      expect(requests[0]?.query).toEqual({ page: 3, page_size: 10 });
    } finally {
      api.dispose();
    }
  });
});
