import {
  parseRuntimeEnvironment,
  type RuntimeEnvironment,
} from '@/lib/runtime-environment';

export function currentRuntimeEnvironment(): RuntimeEnvironment {
  return parseRuntimeEnvironment(process.env.TEMPO_ENV);
}
