import { describe, expect, it } from 'vitest';
import type { ControlStore } from '../server/control/store';
import { apiAuthorization, apiScopeForPath } from '../server/control/admin-api';
import { isGenerationPath } from '../server/api/in-flight-limiter';

describe('percent-encoded request paths', () => {
  it('classifies encoded generation and translation paths with the generate scope', () => {
    expect(apiScopeForPath('/api/v1/%67enerate')).toBe('generate');
    expect(apiScopeForPath('/api/v1/%67enerate/batch')).toBe('generate');
    expect(apiScopeForPath('/api/v1/address-%74ranslation')).toBe('generate');
    expect(apiScopeForPath('/api/v1/countries')).toBe('read');
  });

  it('requires the generate scope before authorizing an encoded request', async () => {
    const scopes: string[] = [];
    const control = {
      authorizeApiTokenDetailed: async (_secret: string, scope: string) => {
        scopes.push(scope);
        return scope === 'generate' ? { status: 'unauthorized' } : { status: 'authorized', id: 1, name: 'read' };
      }
    } as unknown as ControlStore;

    for (const path of ['/api/v1/%67enerate', '/api/v1/%67enerate/batch', '/api/v1/address-%74ranslation']) {
      const result = await apiAuthorization(control, new Request(`http://localhost${path}`, {
        headers: { Authorization: 'Bearer read-token' }
      }));
      expect(result.status).toBe('unauthorized');
    }
    expect(scopes).toEqual(['generate', 'generate', 'generate']);
  });

  it('recognizes encoded generation paths for the in-flight limiter without decoding encoded slashes', () => {
    expect(isGenerationPath('/api/v1/%67enerate')).toBe(true);
    expect(isGenerationPath('/api/v1/%67enerate/batch')).toBe(true);
    expect(isGenerationPath('/v1/%67enerate')).toBe(true);
    expect(isGenerationPath('/api/v1/generate%2Fbatch')).toBe(false);
  });
});
