import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";

import type { PickerOption } from "./option-picker";

export function useModelOptions(): { options: PickerOption[]; loading: boolean } {
  const paseo = usePaseo();
  const [options, setOptions] = useState<PickerOption[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      const available = await paseo.providers.listAvailable();
      const providers = available.providers.filter((entry) => entry.available).map((entry) => entry.provider);
      const lists = await Promise.all(
        providers.map(function (provider) {
          return paseo.providers.listModels(provider).catch(() => null);
        }),
      );
      const next: PickerOption[] = [];
      lists.forEach((result, index) => {
        const provider = providers[index];
        if (result === null || provider === undefined) return;
        (result.models ?? [])
          .filter((model) => model.isSelectable !== false)
          .forEach((model) => next.push({ label: model.label, value: `${provider}/${model.id}`, detail: provider }));
      });
      if (!cancelled) setOptions(next);
    }
    load()
      .catch((caught: unknown) => {
        console.warn("[chief-of-staff] could not list models", caught);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paseo]);

  return { options, loading };
}

export function withCurrent(options: readonly PickerOption[], current: string): PickerOption[] {
  if (current === "" || options.some((option) => option.value === current)) return [...options];
  return [{ label: current, value: current, detail: "not offered right now" }, ...options];
}

export function useModeOptions(selection: string): { label: string; value: string }[] {
  const paseo = usePaseo();
  const provider = selection.split("/")[0] ?? "";
  const [modes, setModes] = useState<{ label: string; value: string }[]>([]);

  useEffect(() => {
    if (provider === "") {
      setModes([]);
      return;
    }
    let cancelled = false;
    paseo.providers
      .listModes(provider)
      .then((result) => {
        if (cancelled) return;
        setModes((result.modes ?? []).map((mode) => ({ label: mode.label, value: mode.id })));
      })
      .catch((caught: unknown) => {
        console.warn(`[chief-of-staff] could not list modes of ${provider}`, caught);
        if (!cancelled) setModes([]);
      });
    return () => {
      cancelled = true;
    };
  }, [paseo, provider]);

  return modes;
}
