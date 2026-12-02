import { describe, expect, it } from "vitest";
import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import {
  classifySesError,
  createLogProvider,
  createNotificationProvider,
  createSesEmailSender,
  createSparrowSmsSender,
  NotificationSendError,
  sparrowNumber,
} from "./index.js";

function logSpy() {
  const lines: { obj: Record<string, unknown>; msg: string }[] = [];
  return {
    logger: { info: (obj: Record<string, unknown>, msg: string) => lines.push({ obj, msg }) },
    lines,
  };
}
const body = { html: "<p>Hi</p>", text: "Hi, your link: https://x/admin-setup#token=secret" };

describe("log adapter", () => {
  it("development: logs the message so a developer can read it; nothing is sent", async () => {
    const { logger, lines } = logSpy();
    const p = createLogProvider({ logger: logger as never, redact: false });
    expect(await p.sendEmail("anita@example.com", "Booking confirmed", body)).toEqual({
      provider: "log",
      providerMessageId: "log-1",
    });
    await p.sendSms("+9779812345678", "MeroStay: booking confirmed");
    expect(lines[0]!.obj).toMatchObject({
      channel: "email",
      to: "anita@example.com",
      text: body.text,
    });
    expect(lines[1]!.obj).toMatchObject({ channel: "sms", to: "+9779812345678" });
  });

  it("redacted (production with NOTIFICATIONS_MODE=log): no body, masked recipient", async () => {
    const { logger, lines } = logSpy();
    const p = createLogProvider({ logger: logger as never, redact: true });
    await p.sendEmail("anita@example.com", "Set up your account", body);
    await p.sendSms("+9779812345678", "secret text");
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain("token=secret");
    expect(logged).not.toContain("secret text");
    expect(logged).not.toContain("anita@");
    expect(lines[0]!.obj).toMatchObject({ to: "a***@example.com", subject: "Set up your account" });
    expect(lines[1]!.obj).toMatchObject({ to: "***678" });
  });

  it("the factory gives the log adapter for log delivery", async () => {
    const { logger, lines } = logSpy();
    const p = createNotificationProvider({ mode: "log", redact: false }, logger as never);
    await p.sendSms("+9779812345678", "hello");
    expect(lines).toHaveLength(1);
  });
});

describe("Sparrow SMS adapter", () => {
  const config = {
    token: "sparrow-secret-token",
    from: "TheAlert",
    apiUrl: "https://sparrow.test/v2/sms/",
  };
  const fakeFetch = (status: number, json: unknown, seen?: { body?: string }) =>
    ((_url: string | URL | Request, init?: RequestInit) => {
      if (seen) seen.body = init?.body instanceof URLSearchParams ? init.body.toString() : "";
      return Promise.resolve(new Response(JSON.stringify(json), { status }));
    }) as typeof fetch;

  it("sends a Nepali number as 10 digits, with the token in the body", async () => {
    const seen: { body?: string } = {};
    const send = createSparrowSmsSender(
      config,
      fakeFetch(200, { response_code: 200, count: 1 }, seen),
    );
    expect(await send("+9779812345678", "hello")).toEqual({
      provider: "sparrow",
      providerMessageId: null,
    });
    const params = new URLSearchParams(seen.body);
    expect(Object.fromEntries(params)).toEqual({
      token: "sparrow-secret-token",
      from: "TheAlert",
      to: "9812345678",
      text: "hello",
    });
  });

  it("classifies failures; the token never appears in an error", async () => {
    const outcome = async (fetchImpl: typeof fetch, to = "+9779812345678") => {
      try {
        await createSparrowSmsSender(config, fetchImpl)(to, "hello");
      } catch (err) {
        expect(err).toBeInstanceOf(NotificationSendError);
        const e = err as NotificationSendError;
        expect(e.message).not.toContain("sparrow-secret-token");
        return [e.permanent, e.message];
      }
      return "sent";
    };
    expect(await outcome(fakeFetch(403, { response_code: 1002 }))).toEqual([
      true,
      "Sparrow SMS refused (HTTP 403, code 1002)",
    ]);
    expect(await outcome(fakeFetch(503, {}))).toEqual([false, "Sparrow SMS refused (HTTP 503)"]);
    expect(await outcome(fakeFetch(429, {}))).toEqual([false, "Sparrow SMS refused (HTTP 429)"]);
    expect(await outcome(() => Promise.reject(new Error("ECONNRESET")))).toEqual([
      false,
      "Sparrow SMS could not be reached",
    ]);
    expect(await outcome(fakeFetch(200, {}), "+14155550100")).toEqual([
      true,
      "Sparrow SMS sends to Nepali mobile numbers only",
    ]);
  });

  it("knows Nepali mobile numbers", () => {
    expect(sparrowNumber("+9779812345678")).toBe("9812345678");
    expect(sparrowNumber("+9779712345678")).toBe("9712345678");
    expect(sparrowNumber("+977014123456")).toBeNull(); // a landline
    expect(sparrowNumber("9812345678")).toBeNull();
  });
});

describe("Amazon SES adapter", () => {
  const config = { region: "ap-south-1", fromEmail: "MeroStay <no-reply@merostay.example>" };

  it("sends a simple HTML + text email from the configured sender", async () => {
    let command: SendEmailCommand | undefined;
    const send = createSesEmailSender(config, (c) => {
      command = c;
      return Promise.resolve({ MessageId: "ses-123" });
    });
    expect(await send("anita@example.com", "Booking confirmed", body)).toEqual({
      provider: "ses",
      providerMessageId: "ses-123",
    });
    expect(command!.input).toMatchObject({
      FromEmailAddress: "MeroStay <no-reply@merostay.example>",
      Destination: { ToAddresses: ["anita@example.com"] },
      Content: {
        Simple: {
          Subject: { Data: "Booking confirmed" },
          Body: { Html: { Data: body.html }, Text: { Data: body.text } },
        },
      },
    });
  });

  it("retries throttling and outages, not rejected messages", async () => {
    const as = (name: string, httpStatusCode?: number) =>
      classifySesError(Object.assign(new Error("x"), { name, $metadata: { httpStatusCode } }));
    expect(as("TooManyRequestsException", 429).permanent).toBe(false);
    expect(as("InternalServiceErrorException", 500).permanent).toBe(false);
    expect(as("TypeError").permanent).toBe(false); // no HTTP answer: network trouble
    expect(as("MessageRejected", 400)).toMatchObject({
      permanent: true,
      message: "SES MessageRejected (HTTP 400)",
    });
    expect(as("BadRequestException", 400).permanent).toBe(true);
    const send = createSesEmailSender(config, () =>
      Promise.reject(
        Object.assign(new Error("Email address is not verified"), {
          name: "MessageRejected",
          $metadata: { httpStatusCode: 400 },
        }),
      ),
    );
    await expect(send("anita@example.com", "s", body)).rejects.toMatchObject({ permanent: true });
  });
});
