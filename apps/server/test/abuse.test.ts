/** Sign-up guard helpers that need no database: the client address behind a proxy, the mailbox key, disposable domains. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clientIp, WindowCounter, emailKey, isDisposable, emailDomain } from "../src/abuse.js";
import { parseTrustedProxies } from "../src/lib/trusted-proxies.js";
import { CLIENT_IP_HEADER, withClientIp } from "../src/auth.js";

const trust = (over: Partial<Parameters<typeof clientIp>[2]> = {}): Parameters<typeof clientIp>[2] => ({
  TRUST_PROXY: true,
  TRUSTED_PROXY_HEADER: "x-forwarded-for",
  TRUSTED_PROXY_HOPS: 1,
  TRUSTED_PROXIES: "",
  ...over,
});
/** the connection's own address: a proxy on a Docker network, or the client itself with no proxy */
const PEER = "172.18.0.5";

describe("clientIp", () => {
  it("takes the X-Forwarded-For entry `hops` from the right, so entries a client prepends are ignored", () => {
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "9.9.9.9, 6.6.6.6, 2.2.2.2" }), PEER, trust()), "2.2.2.2");
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "2.2.2.2" }), PEER, trust()), "2.2.2.2");
    assert.equal(clientIp(new Headers({ "x-forwarded-for": " 9.9.9.9 , 2.2.2.2 , 3.3.3.3" }), PEER, trust({ TRUSTED_PROXY_HOPS: 2 })), "2.2.2.2");
    // fewer entries than proxies: it did not come through them all, so the connection is all that is known
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "2.2.2.2" }), PEER, trust({ TRUSTED_PROXY_HOPS: 2 })), PEER);
  });
  it("reads only the selected header", () => {
    const h = new Headers({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "4.4.4.4", "x-forwarded-for": "2.2.2.2" });
    assert.equal(clientIp(h, PEER, trust()), "2.2.2.2");
    assert.equal(clientIp(h, PEER, trust({ TRUSTED_PROXY_HEADER: "cf-connecting-ip" })), "1.1.1.1");
    assert.equal(clientIp(h, PEER, trust({ TRUSTED_PROXY_HEADER: "x-real-ip" })), "4.4.4.4");
    assert.equal(clientIp(new Headers({ "cf-connecting-ip": "1.1.1.1" }), PEER, trust()), PEER);
  });
  it("without a trusted proxy it is the connection's address, whatever the client sends", () => {
    const off = trust({ TRUST_PROXY: false });
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "2.2.2.2" }), "198.51.100.7", off), "198.51.100.7");
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "6.6.6.6" }), "198.51.100.7", off), "198.51.100.7", "a new header is not a new address");
    assert.equal(clientIp(new Headers(), "::ffff:198.51.100.7", off), "198.51.100.7", "an IPv4 client on a dual-stack socket");
    assert.equal(clientIp(new Headers(), PEER, trust()), PEER, "header missing behind a proxy");
    assert.equal(clientIp(new Headers({ "x-forwarded-for": "2.2.2.2" }), null, off), null, "no connection (in-process)");
  });
  it("with TRUSTED_PROXIES, honours the header only on a connection from one of them", () => {
    const listed = trust({ TRUSTED_PROXIES: "172.16.0.0/12, ::1" });
    const h = new Headers({ "x-forwarded-for": "2.2.2.2" });
    assert.equal(clientIp(h, PEER, listed), "2.2.2.2");
    assert.equal(clientIp(h, "::1", listed), "2.2.2.2");
    assert.equal(clientIp(h, "198.51.100.7", listed), "198.51.100.7", "around the proxy: its own address");
    assert.equal(clientIp(h, null, listed), null, "an unknown peer is not a listed proxy");
  });
  it("refuses a TRUSTED_PROXIES entry that is not an address or a range", () => {
    assert.doesNotThrow(() => parseTrustedProxies("10.0.0.0/8, 192.168.1.10, fd00::/8, ::1"));
    for (const bad of ["10.0.0.0/33", "proxy.local", "10.0.0.0/", "1.2.3.4/8/9"]) assert.throws(() => parseTrustedProxies(bad), /TRUSTED_PROXIES/, bad);
  });
});

describe("withClientIp (the address Better Auth rate-limits on)", () => {
  const post = (headers: Record<string, string>) =>
    new Request("http://app.test/api/auth/sign-in/email", { method: "POST", headers, body: JSON.stringify({ email: "a@b.test" }) });
  it("hands Better Auth the resolved address from a multi-hop X-Forwarded-For, and keeps the body", async () => {
    const r = withClientIp(post({ "x-forwarded-for": "9.9.9.9, 2.2.2.2", "content-type": "application/json" }), PEER, trust());
    assert.equal(r.headers.get(CLIENT_IP_HEADER), "2.2.2.2");
    assert.deepEqual(await r.json(), { email: "a@b.test" });
  });
  it("drops a client-sent value, and sends the connection's address when the proxy is not trusted", () => {
    assert.equal(withClientIp(post({ [CLIENT_IP_HEADER]: "6.6.6.6", "x-forwarded-for": "2.2.2.2" }), PEER, trust()).headers.get(CLIENT_IP_HEADER), "2.2.2.2");
    const direct = trust({ TRUST_PROXY: false });
    // two sign-in attempts with different forwarded values from one connection share one rate-limit key
    const a = withClientIp(post({ [CLIENT_IP_HEADER]: "6.6.6.6", "x-forwarded-for": "2.2.2.2" }), "198.51.100.7", direct);
    const b = withClientIp(post({ "x-forwarded-for": "3.3.3.3" }), "198.51.100.7", direct);
    assert.equal(a.headers.get(CLIENT_IP_HEADER), "198.51.100.7");
    assert.equal(b.headers.get(CLIENT_IP_HEADER), "198.51.100.7");
  });
});

describe("WindowCounter", () => {
  it("allows `max` hits per key per window, then refuses until the next window", () => {
    let t = 0;
    const c = new WindowCounter(2, 1000, () => t);
    assert.deepEqual([c.hit("a"), c.hit("a"), c.hit("a"), c.hit("b")], [true, true, false, true]);
    t = 1000;
    assert.equal(c.hit("a"), true);
  });
});

describe("emailKey", () => {
  it("folds case, gmail dots and +tags; keeps dots elsewhere", () => {
    assert.equal(emailKey("John.Doe+promo@Gmail.com"), "johndoe@gmail.com");
    assert.equal(emailKey("john.doe@googlemail.com"), "johndoe@gmail.com");
    assert.equal(emailKey("Jane.Roe+x@Example.org"), "jane.roe@example.org");
    assert.equal(emailKey("nobody"), "nobody");
  });
});

describe("isDisposable", () => {
  it("knows the common services and their subdomains, not ordinary providers", () => {
    assert.equal(isDisposable("a@mailinator.com"), true);
    assert.equal(isDisposable("a@mail.mailinator.com"), true);
    assert.equal(isDisposable("a@gmail.com"), false);
    assert.equal(isDisposable("a@example.test"), false);
    assert.equal(emailDomain("A@Example.COM"), "example.com");
  });
});
