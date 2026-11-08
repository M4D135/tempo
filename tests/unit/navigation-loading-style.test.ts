import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('flou pendant les écrans de chargement', () => {
  it('floute le fond du calque sans flouter son indicateur', () => {
    const component = read('src/components/navigation-blur.tsx');
    const shell = read('src/components/app-shell.tsx');

    expect(component).not.toContain('<style>');
    expect(component).toContain('bg-bg/20 backdrop-blur-[4px]');
    expect(component).toContain("sidebarCollapsed ? 'lg:left-16' : 'lg:left-60'");
    expect(shell).toContain('<NavigationBlur sidebarCollapsed={sidebarCollapsed} />');
    expect(component).not.toContain('filter: blur(');
    expect(component).not.toContain('nav-blur');
  });
});
