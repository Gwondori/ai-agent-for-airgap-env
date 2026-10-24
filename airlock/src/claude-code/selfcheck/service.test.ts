import { describe, expect, it } from 'vitest';

import { BASE_URL_ENV, buildProbeEnv, evaluateSession, findNewBuiltinTools, parseEnvironmentVariables, parseInitLine, PROBE_ARGS, probeInputLine, selfCheckKey, sessionProblems, unwrappedProblems } from './service';

const ALLOW = ['Task', 'WebFetch'];
const LOCAL = ['Bash', 'Read'];

function initLine(tools: string[], servers: { name: string; status: string }[] = []): string {
    return JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: servers, cwd: '/s' });
}

describe('parseInitLine', () => {
    it('extracts tools and MCP server states from system/init', () => {
        expect(parseInitLine(initLine(['Task', 'mcp__airlock__Read'], [{ name: 'airlock', status: 'connected' }]))).toEqual({ tools: ['Task', 'mcp__airlock__Read'], mcpServers: [{ name: 'airlock', status: 'connected' }] });
    });

    it('ignores other messages and broken lines', () => {
        expect(parseInitLine(JSON.stringify({ type: 'assistant' }))).toBeUndefined();
        expect(parseInitLine('{not json')).toBeUndefined();
        expect(parseInitLine('')).toBeUndefined();
    });
});

describe('probe input', () => {
    it('runs a non-persistent stream-json session and sends one user message', () => {
        expect(PROBE_ARGS).toEqual(expect.arrayContaining(['--print', '--no-session-persistence', '--input-format', '--output-format']));
        const line = probeInputLine();
        expect(line.endsWith('\n')).toBe(true);
        expect(JSON.parse(line).type).toBe('user');
    });
});

describe('buildProbeEnv', () => {
    it('applies extension variables and points the API at the closed port last', () => {
        const env = buildProbeEnv({ PATH: '/bin', [BASE_URL_ENV]: 'https://proxy' }, [{ name: 'AIRLOCK_CLI_PATH', value: '/c' }, { name: BASE_URL_ENV, value: 'https://other' }], 'http://127.0.0.1:1');
        expect(env).toEqual({ PATH: '/bin', AIRLOCK_CLI_PATH: '/c', [BASE_URL_ENV]: 'http://127.0.0.1:1' });
    });

    it('keeps only well formed environment variable entries', () => {
        expect(parseEnvironmentVariables([{ name: 'A', value: '1' }, { name: '', value: 'x' }, { name: 'B' }, 'C'])).toEqual([{ name: 'A', value: '1' }]);
        expect(parseEnvironmentVariables(undefined)).toEqual([]);
    });
});

describe('evaluateSession and sessionProblems', () => {
    it('passes a restricted session with Airlock tools', () => {
        const findings = evaluateSession({ tools: ['Task', 'mcp__airlock__Read', 'mcp__other__x'], mcpServers: [{ name: 'airlock', status: 'connected' }] }, ALLOW, LOCAL);
        expect(sessionProblems(findings)).toEqual([]);
    });

    it('reports leaked local tools, an ignored allowlist and a missing MCP server', () => {
        const findings = evaluateSession({ tools: ['Task', 'Bash', 'NewTool'], mcpServers: [] }, ALLOW, LOCAL);
        expect(findings.leakedLocalTools).toEqual(['Bash']);
        expect(findings.unexpectedBuiltinTools).toEqual(['NewTool']);
        const problems = sessionProblems(findings);
        expect(problems).toHaveLength(3);
        expect(problems[2]).toContain('missing');
    });

    it('reports a failed Airlock MCP connection', () => {
        const findings = evaluateSession({ tools: ['Task'], mcpServers: [{ name: 'airlock', status: 'failed' }] }, ALLOW, LOCAL);
        expect(sessionProblems(findings)).toEqual([expect.stringContaining('failed')]);
    });
});

describe('unwrappedProblems', () => {
    const AIRLOCK = [{ name: 'airlock', status: 'connected' }];

    it('passes when the deny rules removed every local tool and the project MCP server is connected', () => {
        expect(unwrappedProblems({ tools: ['Task', 'WebFetch', 'mcp__airlock__Read'], mcpServers: AIRLOCK }, LOCAL)).toEqual([]);
    });

    it('reports local tools that survive without the wrapper', () => {
        expect(unwrappedProblems({ tools: ['Task', 'Read'], mcpServers: AIRLOCK }, LOCAL)).toEqual([expect.stringContaining('Read')]);
    });

    it('reports a missing project MCP server without the wrapper', () => {
        expect(unwrappedProblems({ tools: ['Task'], mcpServers: [] }, LOCAL)).toEqual([expect.stringContaining('missing')]);
    });
});

describe('findNewBuiltinTools', () => {
    it('lists built-in tools that are on neither list and ignores MCP tools', () => {
        expect(findNewBuiltinTools({ tools: ['Task', 'Bash', 'Shiny', 'mcp__x__y'], mcpServers: [] }, ALLOW, LOCAL)).toEqual(['Shiny']);
    });
});

describe('selfCheckKey', () => {
    it('changes when any part changes and tolerates missing parts', () => {
        expect(selfCheckKey(['2.1.301', '/c', undefined, 1])).toBe('2.1.301|/c||1');
        expect(selfCheckKey(['2.1.301', '/c'])).not.toBe(selfCheckKey(['2.1.302', '/c']));
    });
});
