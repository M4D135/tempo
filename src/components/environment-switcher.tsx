'use client';

import { useRef, useState } from 'react';
import { Database } from 'lucide-react';
import {
  ENVIRONMENT_SWITCH_ENDPOINTS,
  type RuntimeEnvironment,
} from '@/lib/runtime-environment';

export function EnvironmentSwitcher({
  environment,
}: {
  environment: RuntimeEnvironment;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const [switching, setSwitching] = useState(false);

  return (
    <form
      ref={formRef}
      method="post"
      action={ENVIRONMENT_SWITCH_ENDPOINTS[environment]}
      className="inline-flex items-center gap-2 rounded-full border border-line bg-sunken/70 py-1 pl-2.5 pr-1"
    >
      <Database className="h-3.5 w-3.5 text-primary-ink" aria-hidden />
      <label
        htmlFor="tempo-environment"
        className="text-xs font-medium text-muted"
      >
        Base
      </label>
      <select
        id="tempo-environment"
        aria-label="Environnement Tempo"
        value={environment}
        disabled={switching}
        onChange={(event) => {
          const target = event.target.value as RuntimeEnvironment;
          if (target === environment || !formRef.current) return;
          setSwitching(true);
          formRef.current.action = ENVIRONMENT_SWITCH_ENDPOINTS[target];
          formRef.current.requestSubmit();
        }}
        className="h-8 cursor-pointer bg-transparent pr-2 text-xs font-semibold text-fg outline-none disabled:cursor-wait disabled:opacity-60"
      >
        <option value="prod">Production</option>
        <option value="dev">Développement</option>
        <option value="staging">Préproduction</option>
      </select>
    </form>
  );
}
