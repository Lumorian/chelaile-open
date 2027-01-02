import test from "node:test";
import assert from "node:assert/strict";

for (const page of ["附近页", "恢复线路"]) {
  test(`演示模式冷启动：${page}首批请求使用样例，不向公交接口发送预存坐标`, async (t) => {
    const geo = { lat: 21.1234567, lng: 110.2345678 };
    const cityId = "241";
    const lineId = "demo-751135962641";
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      requests.push(String(url));
      return Response.json({ ok: true, data: {} });
    });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true, value: { getItem: (key: string) => key === "chelaile.demo" ? "true" : null }
    });
    Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
    t.after(() => {
      Reflect.deleteProperty(globalThis, "localStorage");
      Reflect.deleteProperty(globalThis, "window");
    });
    const { api } = await import("../apps/web/src/api.ts?cold=" + encodeURIComponent(page));
    if (page === "附近页") {
      const [lines, stations] = await Promise.all([
        api.nearbyLines(cityId, geo.lat, geo.lng),
        api.nearbyStations(cityId, geo.lat, geo.lng)
      ]);
      assert.deepEqual(requests, []);
      assert.ok(lines.nearLines.length && stations.nearStations.length);
    } else {
      const route = await api.lineRoute(lineId, cityId);
      const detail = await api.lineDetail({
        lineId, cityId, lineName: "38", direction: 0, stationName: "A", nextStationName: "B", targetOrder: 5, ...geo
      });
      assert.deepEqual(requests, []);
      assert.ok(route.stations.length && detail.buses.length);
    }
  });
}

test("首次安装失败或 ready 超时后可重新注册，成功后复用注册", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { registerServiceWorker } = await import("../apps/web/src/push.ts");
  const worker = Object.assign(new EventTarget(), { state: "installing" });
  const reg = Object.assign(new EventTarget(), { installing: worker, active: null });
  let registrations = 0;
  const sw = {
    register: async () => { registrations++; return reg; },
    ready: new Promise<unknown>(() => {})
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { isSecureContext: true } });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: sw });
  t.mock.method(console, "warn", () => {});
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(navigator, "serviceWorker");
  });
  const first = registerServiceWorker();
  await new Promise<void>((resolve) => setImmediate(resolve));
  worker.state = "redundant";
  worker.dispatchEvent(new Event("statechange"));
  assert.equal(await first, null);
  worker.state = "installing";
  const second = registerServiceWorker();
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  assert.equal(await second, null);
  sw.ready = Promise.resolve(reg);
  assert.equal(await registerServiceWorker(), reg);
  assert.equal(await registerServiceWorker(), reg);
  assert.equal(registrations, 3);
});
