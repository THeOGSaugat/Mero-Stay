"use client";

import { useEffect, useState } from "react";
import { describeApiError } from "@/lib/api-client";
import type { Amenity } from "@/lib/api-types";
import { photoProblem } from "@/lib/reviews-display";
import { Panel } from "../ui/data";
import { Alert, buttonGhost, buttonSecondary, labelClass } from "../ui/primitives";
import { usePartner } from "./partner-context";
import { PartnerError, usePartnerData } from "./partner-ui";

interface PartnerPhoto {
  id: string;
  url: string;
  position: number;
}

/** A private thumbnail: fetched with the provider header, shown from a blob URL. */
function Thumb({ photo, alt }: { photo: PartnerPhoto; alt: string }) {
  const { requestFile } = usePartner();
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    requestFile(`/listing-photos/${photo.id}/file`)
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [photo.id, requestFile]);
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element -- a private blob URL
    <img
      src={src}
      alt={alt}
      className="h-24 w-36 rounded-control border border-line object-cover"
    />
  ) : (
    <div className="h-24 w-36 rounded-control border border-line bg-surface" aria-label={alt} />
  );
}

/**
 * Listing photos (Phase 15, ADR 0021): JPEG/PNG/WebP up to 5 MB (metadata removed), at most 20.
 * The first is the main photo on cards and the listing page. Public once the listing is approved.
 */
export function ListingPhotosPanel({ listingId, title }: { listingId: string; title: string }) {
  const { request } = usePartner();
  const { data, error, reload } = usePartnerData<{ data: PartnerPhoto[] }>(
    `/listings/${listingId}/photos`,
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const photos = data?.data ?? [];

  async function act(run: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await run();
      setMessage({ tone: "success", text: done });
      reload();
    } catch (err) {
      setMessage({ tone: "error", text: describeApiError(err) });
    } finally {
      setBusy(false);
    }
  }

  function upload(file: File) {
    const problem = photoProblem(file);
    if (problem) {
      setMessage({ tone: "error", text: problem });
      return;
    }
    void act(
      () =>
        request(`/listings/${listingId}/photos`, {
          method: "POST",
          rawBody: { data: file, contentType: file.type },
        }),
      "Photo added.",
    );
  }

  function move(index: number, by: number) {
    const ids = photos.map((p) => p.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(index + by, 0, moved!);
    void act(
      () =>
        request(`/listings/${listingId}/photos/order`, { method: "PUT", body: { photoIds: ids } }),
      "Order saved.",
    );
  }

  return (
    <Panel title="Photos">
      <p className="text-sm text-muted">
        The first photo is the main one on search results and the listing page. Customers see the
        photos once the listing is approved.
      </p>
      {error ? <PartnerError view={error} /> : null}
      {message ? (
        <div className="mt-2">
          <Alert tone={message.tone}>{message.text}</Alert>
        </div>
      ) : null}
      <ul className="mt-3 flex flex-wrap gap-3" data-testid="partner-photos">
        {photos.map((photo, i) => (
          <li key={photo.id} className="space-y-1" data-testid="partner-photo">
            <Thumb photo={photo} alt={`Photo ${i + 1} of ${title}`} />
            <p className="text-xs font-medium text-ink">
              {i === 0 ? "Main photo" : `Photo ${i + 1}`}
            </p>
            <div className="flex flex-wrap gap-1">
              {i > 0 ? (
                <button
                  type="button"
                  className={buttonGhost}
                  disabled={busy}
                  onClick={() => move(i, -1)}
                >
                  Earlier
                </button>
              ) : null}
              {i < photos.length - 1 ? (
                <button
                  type="button"
                  className={buttonGhost}
                  disabled={busy}
                  onClick={() => move(i, 1)}
                >
                  Later
                </button>
              ) : null}
              <button
                type="button"
                className={buttonGhost}
                disabled={busy}
                onClick={() =>
                  void act(
                    () =>
                      request(`/listings/${listingId}/photos/${photo.id}`, { method: "DELETE" }),
                    "Photo deleted.",
                  )
                }
              >
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
      {photos.length < 20 ? (
        <label className={`${labelClass} mt-3 block`}>
          Add a photo (JPEG, PNG or WebP, up to 5 MB)
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            disabled={busy}
            data-testid="partner-photo-upload"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) upload(file);
            }}
            className="mt-1 block text-sm"
          />
        </label>
      ) : (
        <p className="mt-3 text-sm text-muted">This listing has the most photos allowed (20).</p>
      )}
    </Panel>
  );
}

/** Amenities: tick from this kind of listing's checklist (the list comes from the API). */
export function ListingAmenitiesPanel({ listingId }: { listingId: string }) {
  const { request } = usePartner();
  const { data, error, setData } = usePartnerData<{
    data: { allowed: Amenity[]; selected: string[] };
  }>(`/listings/${listingId}/amenities`);
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  if (error) return <PartnerError view={error} />;
  if (!data) return null;
  const current = ticked ?? new Set(data.data.selected);
  if (data.data.allowed.length === 0) return null;

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const body = await request<{ data: { allowed: Amenity[]; selected: string[] } }>(
        `/listings/${listingId}/amenities`,
        { method: "PUT", body: { codes: [...current] } },
      );
      setData(body);
      setTicked(null);
      setMessage({ tone: "success", text: "Amenities saved." });
    } catch (err) {
      setMessage({ tone: "error", text: describeApiError(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title="Amenities">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        aria-label="Amenities"
      >
        <div className="grid gap-1 sm:grid-cols-2">
          {data.data.allowed.map((amenity) => (
            <label key={amenity.code} className="flex min-h-9 items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                checked={current.has(amenity.code)}
                onChange={(e) => {
                  const next = new Set(current);
                  if (e.target.checked) next.add(amenity.code);
                  else next.delete(amenity.code);
                  setTicked(next);
                }}
                className="size-4 accent-primary"
              />
              {amenity.name}
            </label>
          ))}
        </div>
        {message ? (
          <div className="mt-2">
            <Alert tone={message.tone}>{message.text}</Alert>
          </div>
        ) : null}
        <button type="submit" className={`${buttonSecondary} mt-3`} disabled={busy}>
          Save amenities
        </button>
      </form>
    </Panel>
  );
}
