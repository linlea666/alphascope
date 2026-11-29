"use client";

import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { bff } from "@/lib/bff";
import { input, primary } from "./ui";

export type Field = {
  name: string;
  label: string;
  type?: "text" | "number" | "checkbox" | "select" | "textarea" | "json" | "list" | "password" | "numbers" | "multi";
  // a multi option with `when` shows (and is sent) only while those selects hold one of the listed values
  options?: (string | { value: string; label: string; when?: Record<string, string[]> })[];
  value?: unknown;
  required?: boolean;
  placeholder?: string;
  wide?: boolean;
  numeric?: boolean;
  help?: string;  // shown as a "?" the reader can hover, and under the field on small screens
  empty?: string;  // a multi with no option showing says this
};

/** A small generic form: collects typed values, sends them through the proxy, shows the result or the error. */
export function FieldForm({ fields, path, method = "POST", submitLabel, showResult = false, successMessage }: {
  fields: Field[];
  path: string;
  method?: "POST" | "PUT" | "PATCH";
  submitLabel?: string;
  showResult?: boolean;
  successMessage?: string;
}) {
  const tc = useTranslations("common");
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.filter((fd) => fd.type === "select").map((fd) => [fd.name, String(fd.value ?? "")])));
  const shown = (o: NonNullable<Field["options"]>[number]) => typeof o === "string" || !o.when
    || Object.entries(o.when).every(([k, vs]) => vs.includes(picked[k]));
  return (
    <form
      // inputs are uncontrolled: when the saved values change (after a save and refresh), remount so they show them
      key={JSON.stringify(fields.map((fd) => fd.value ?? null))}
      className="grid gap-3 md:grid-cols-2"
      action={async (f) => {
        setError(null);
        setResult(null);
        const body: Record<string, unknown> = {};
        // "a.prompt_version" fills body.a.prompt_version
        const put = (name: string, v: unknown) => {
          const path = name.split(".");
          let o = body;
          for (const k of path.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
          o[path[path.length - 1]] = v;
        };
        try {
          for (const fd of fields) {
            const raw = f.get(fd.name);
            const s = raw === null ? "" : String(raw);
            if (fd.type === "multi") put(fd.name, f.getAll(fd.name).map(String));
            else if (fd.type === "checkbox") put(fd.name, raw === "on");
            else if (fd.type === "number") put(fd.name, s === "" ? null : Number(s));
            else if (fd.type === "select" && fd.numeric) put(fd.name, s === "" ? null : Number(s));
            else if (fd.type === "json") put(fd.name, s.trim() ? JSON.parse(s) : {});
            else if (fd.type === "list") put(fd.name, s.split(",").map((x) => x.trim()).filter(Boolean));
            else if (fd.type === "numbers") put(fd.name, s.split(",").map((x) => x.trim()).filter(Boolean).map(Number));
            else put(fd.name, s === "" && !fd.required ? null : s);
          }
        } catch {
          return setError("invalid JSON");
        }
        setBusy(true);
        try {
          const out = await bff(path, method, body, { toast: successMessage });
          if (showResult) setResult(JSON.stringify(out, null, 2));
          router.refresh();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {fields.map((fd) => (
        <label key={fd.name} className={`block text-xs text-muted ${fd.wide || fd.type === "textarea" || fd.type === "json" ? "md:col-span-2" : ""}`}>
          {fd.label}
          {fd.help && <span title={fd.help} className="ml-1 inline-block cursor-help rounded-full border border-border px-1.5 leading-4">?</span>}
          {fd.type === "multi" ? (
            <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-text">
              {fd.options!.filter(shown).map((o) => {
                const { value, label } = typeof o === "string" ? { value: o, label: o } : o;
                return (
                  <label key={`${value}|${label}`} className="flex items-center gap-1">
                    <input type="checkbox" name={fd.name} value={value}
                      defaultChecked={Array.isArray(fd.value) && (fd.value as string[]).includes(value)} />{label}
                  </label>
                );
              })}
              {fd.empty && !fd.options!.some(shown) && <span className="text-muted">{fd.empty}</span>}
            </span>
          ) : fd.type === "checkbox" ? (
            <input type="checkbox" name={fd.name} defaultChecked={Boolean(fd.value)} className="ml-2" />
          ) : fd.type === "select" ? (
            <select name={fd.name} defaultValue={String(fd.value ?? "")} className={input}
              onChange={(e) => setPicked((p) => ({ ...p, [fd.name]: e.target.value }))}>
              {fd.options!.map((o) => typeof o === "string"
                ? <option key={o} value={o}>{o}</option>
                : <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          ) : fd.type === "textarea" || fd.type === "json" ? (
            <textarea name={fd.name} className={`${input} ${fd.type === "json" ? "h-28 font-mono text-xs" : "h-40"}`} placeholder={fd.placeholder}
              defaultValue={fd.type === "json" ? JSON.stringify(fd.value ?? {}, null, 2) : String(fd.value ?? "")} required={fd.required} />
          ) : (
            <input name={fd.name} type={fd.type === "number" ? "number" : fd.type === "password" ? "password" : "text"} step="any"
              className={input} placeholder={fd.placeholder} required={fd.required}
              defaultValue={Array.isArray(fd.value) ? fd.value.join(", ") : fd.value === null || fd.value === undefined ? "" : String(fd.value)} />
          )}
        </label>
      ))}
      <div className="md:col-span-2">
        <button className={primary} disabled={busy}>{busy ? tc("loading") : submitLabel ?? tc("save")}</button>
        {error && <span className="ml-3 text-xs text-down">{error}</span>}
        {result && <pre className="mt-2 max-h-60 overflow-auto rounded bg-panel-2 p-2 text-xs">{result}</pre>}
      </div>
    </form>
  );
}
