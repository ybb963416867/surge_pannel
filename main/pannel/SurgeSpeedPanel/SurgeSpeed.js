// Surge Speed Panel — 独立 Surge generic 脚本（不依赖 Sub-Store）。
// 外部订阅枚举：Surge Mac 6.11.0+ / iOS 6.0.0+。
// 参数通过 [Script] argument 传入，使用 | 分隔 key=value，URL 内的 & 不必编码。
// 文档：https://manual.nssurge.com/tools/http-api.html
//       https://manual.nssurge.com/scripting/api.html
//       https://manual.nssurge.com/tools/panel.html
// 本脚本只读策略列表、发起指定策略 HTTP 请求、返回 Panel 文本；不切换或修改策略。
// 测速为完整响应的端到端平均吞吐（Mbps），不是链路峰值。

(async function () {
    'use strict';
    const MiB = 1024 * 1024;
    const DEFAULT_URL = 'https://speed.cloudflare.com/__down?bytes={bytes}';
    const DEFAULT_LATENCY_URL = 'https://cp.cloudflare.com/generate_204';
    const STORE_KEY = 'SurgeSpeedPanel.last.v1';
    const START = Date.now();
    let finished = false;

    function done(panel) {
        if (finished) return;
        finished = true;
        $done(panel);
    }

    function panel(title, content, style) {
        return { title, content, style: style || 'info' };
    }

    function log(s) {
        try { console.log('[Surge Speed] ' + s); } catch (_) {}
    }

    function safeSave(value) {
        try {
            if (typeof $persistentStore !== 'undefined') {
                $persistentStore.write(JSON.stringify(value), STORE_KEY);
            }
        } catch (_) {}
    }

    function cachedPanel() {
        try {
            if (typeof $persistentStore !== 'undefined') {
                const p = JSON.parse($persistentStore.read(STORE_KEY) || 'null');
                if (p && typeof p.title === 'string' && typeof p.content === 'string') return p;
            }
        } catch (_) {}
        return null;
    }

    // 只在手动点击、脚本编辑器、手动 API/快捷指令等情况下进行测速。
    // 若其他配置意外启用了 update-interval，只展示上次结果，不消耗测速流量。
    if (typeof $trigger !== 'undefined' && $trigger === 'auto-interval') {
        return done(cachedPanel() || panel('Surge Speed', '点击刷新开始测速（仅手动）'));
    }

    try {
        if (typeof $httpAPI !== 'function' || typeof $httpClient === 'undefined') {
            throw new Error('当前环境缺少 Surge HTTP API 或 HTTP Client');
        }
        const a = parseArgs(typeof $argument === 'undefined' ? '' : $argument);
        const warnings = [];
        let url = urlValue(a.url || DEFAULT_URL);
        // Apple large 在实际测试中返回 4–8 GiB，且忽略 Range；不发起整文件请求。
        if (/^https?:\/\/mensura\.cdn-apple\.com(?::\d+)?\/api\/v1\/gm\/large(?:[/?#]|$)/i.test(url)) {
            url = DEFAULT_URL;
            warnings.push('Apple large 不支持本模式，已回退 Cloudflare');
        }
        if (!url.includes('{bytes}')) {
            throw new Error('下载 URL 必须包含 {bytes} 占位符，且服务器按该值返回指定大小；禁止下载未知大小的固定文件');
        }
        const latencyURL = urlValue(a.latency_url || DEFAULT_LATENCY_URL);
        const c = {
            url,
            latencyURL,
            latencyStatus: int(a.latency_status, 204, 200, 299),
            latencyTimeout: int(a.latency_timeout, 3, 1, 15),
            latencyConcurrency: int(a.latency_concurrency, 16, 1, 32),
            probeSize: num(a.probe_size, 1, 0.125, 4),
            probeTimeout: int(a.probe_timeout, 5, 1, 30),
            probeConcurrency: int(a.probe_concurrency, 4, 1, 8),
            finalSize: num(a.final_size, 8, 0.25, 16),
            finalTimeout: int(a.final_timeout, 8, 1, 60),
            finalConcurrency: int(a.final_concurrency, 1, 1, 4),
            candidateCount: int(a.candidates, 20, 1, 50),
            top: int(a.top, 10, 1, 20),
            budget: int(a.budget, 540, 30, 540),
            // 可选：排除本地直连别名、流量提示等名称。默认只过滤已知内置策略。
            exclude: a.exclude ? new RegExp(a.exclude, 'i') : null,
        };
        if (c.finalSize < c.probeSize) throw new Error('final_size 不能小于 probe_size');
        c.candidateCount = Math.max(c.candidateCount, c.top);
        const deadline = START + c.budget * 1000;

        const discovery = await enumeratePolicies(c.exclude);
        if (!discovery.externalSupported) {
            warnings.push('外部节点列表不可用：仅统计本地节点（检查版本）');
        }
        const nodes = discovery.nodes;
        if (!nodes.length) {
            return done(panel('Surge Speed · 无节点',
                ['没有可枚举的代理策略。', ...warnings].join('\n'), 'alert'));
        }
        log('节点: ' + nodes.length + '，本地 ' + discovery.local + '，外部 ' + discovery.external);

        let downloaded = 0;
        function remaining(deadlineMs, timeout) {
            // 给结果汇总留至少约 2 秒，因此不会在整体超时前启动明显无法收尾的请求。
            return Math.min(timeout, Math.floor((deadlineMs - Date.now() - 2000) / 1000));
        }
        const stats = { latencyAttempt: 0, probeAttempt: 0, finalAttempt: 0 };
        // 为第二阶段预留时间；默认 150 节点的理论最坏时间约 380 秒。
        const reserveFinal = Math.min(c.budget * 1000 * 0.45,
            (Math.ceil(c.candidateCount / c.finalConcurrency) * c.finalTimeout + 5) * 1000);
        const probeDeadline = deadline - reserveFinal;
        const reserveProbe = Math.min(c.budget * 1000 * 0.6,
            (Math.ceil(nodes.length / c.probeConcurrency) * c.probeTimeout + 5) * 1000);
        const latencyDeadline = Math.max(Date.now() + 3000,
            Math.min(probeDeadline - 3000, Math.max(START + c.budget * 1000 * 0.2, probeDeadline - reserveProbe)));

        // 1. 快速延迟检测：HTTP 204 完整请求耗时（包含必要的连接建立时间）。
        const latency = await pool(nodes, c.latencyConcurrency, async node => {
            const t = remaining(latencyDeadline, c.latencyTimeout);
            if (t < 1) return null;
            stats.latencyAttempt++;
            try {
                const r = await request(node, c.latencyURL, t, false);
                if (r.status !== c.latencyStatus) return null;
                return { ...node, latency: r.ms };
            } catch (_) { return null; }
        });
        const online = latency.filter(Boolean).sort((x,y) => x.latency - y.latency);
        log('延迟可用 ' + online.length + '/' + stats.latencyAttempt);

        // 2. 第一轮：所有通过延迟检测的节点，小文件快速粗测。
        const probe = await pool(online, c.probeConcurrency, async node => {
            const t = remaining(probeDeadline, c.probeTimeout);
            if (t < 1) return null;
            stats.probeAttempt++;
            try {
                const speed = await download(node, c.probeSize, t);
                return { ...node, speed };
            } catch (_) { return null; }
        });
        const rough = probe.filter(Boolean).sort(bySpeed);
        log('初测成功 ' + rough.length + '/' + stats.probeAttempt);

        // 3. 第二轮：仅复测初测前 N 名；默认串行，降低带宽竞争。
        const candidates = rough.slice(0, c.candidateCount);
        const refined = await pool(candidates, c.finalConcurrency, async node => {
            const t = remaining(deadline, c.finalTimeout);
            if (t < 1) return null;
            stats.finalAttempt++;
            try {
                const speed = await download(node, c.finalSize, t);
                return { ...node, speed };
            } catch (_) { return null; }
        });
        const final = refined.filter(Boolean).sort(bySpeed);
        const used = new Set(final.map(n => n.id));
        const top = final.slice(0, c.top);
        const fallback = rough.filter(n => !used.has(n.id)).slice(0, Math.max(0, c.top - top.length));
        const incomplete = stats.latencyAttempt < nodes.length ||
            stats.probeAttempt < online.length || stats.finalAttempt < candidates.length;
        if (incomplete) warnings.push('达到时间预算，部分节点未测完');

        // 复测排行榜与初测候补分开，避免把不同传输大小/并发条件的值混成同一排名。
        const lines = [
            '更新时间 ' + timestamp(new Date()),
            '节点 ' + nodes.length + '（本地 ' + discovery.local + ' / 外部 ' + discovery.external + '）',
            '延迟 ' + online.length + '/' + stats.latencyAttempt + ' · 初测 ' + rough.length + '/' + stats.probeAttempt + ' · 复测 ' + final.length + '/' + stats.finalAttempt,
            '已完整接收 ' + (downloaded / MiB).toFixed(1) + ' MiB · 耗时 ' + ((Date.now()-START)/1000).toFixed(1) + 's',
        ];
        if (top.length) {
            lines.push('', '下载速度 TOP ' + top.length + '（复测）');
            top.forEach((n,i) => lines.push((i+1) + '. ' + displayName(n) + '\n    ' +
                n.speed.toFixed(1) + ' Mbps  ·  ' + n.latency + ' ms'));
        }
        if (fallback.length) {
            lines.push('', '初测候补（仅供参考）');
            fallback.forEach((n,i) => lines.push((i+1) + '. ' + displayName(n) + '\n    ~' +
                n.speed.toFixed(1) + ' Mbps  ·  ' + n.latency + ' ms'));
        }
        if (!top.length && !fallback.length) lines.push('', '无有效下载结果，请检查测速 URL、超时及节点可用性。');
        if (warnings.length) lines.push('', ...warnings.map(w => '⚠ ' + w));
        const result = panel('Surge Speed · ' +
            (top.length ? top[0].speed.toFixed(1) + ' Mbps' : fallback.length ? '仅初测' : '无结果'),
            lines.join('\n'), warnings.length || !top.length ? 'alert' : 'good');
        safeSave(result);
        log('测速完成');
        done(result);

        async function download(node, size, timeout) {
            const bytes = Math.round(size * MiB);
            const dest = c.url.replace(/\{bytes\}/g, String(bytes));
            const r = await request(node, dest, timeout, true);
            if (r.bytes !== null) downloaded += r.bytes;
            if (r.status !== 200 || r.bytes !== bytes) throw new Error('HTTP 状态或响应大小不符合预期');
            const encoding = header(r.headers, 'content-encoding').toLowerCase();
            if (encoding && encoding !== 'identity') throw new Error('响应压缩');
            const contentType = header(r.headers, 'content-type').toLowerCase();
            if (/^(text\/html|application\/xhtml\+xml)(?:;|$)/.test(contentType)) throw new Error('HTML 响应');
            const contentLength = header(r.headers, 'content-length');
            if (/^\d+$/.test(contentLength) && Number(contentLength) !== bytes) throw new Error('响应长度不符');
            return r.bytes * 8 / 1000000 / (r.ms / 1000);
        }
    } catch (e) {
        const message = e && e.message ? String(e.message) : '未知错误';
        log(message);
        done(panel('Surge Speed · 测速失败', message, 'error'));
    }

    // -------------------- 公共函数 --------------------
    function parseArgs(raw) {
        const result = Object.create(null);
        String(raw || '').split('|').forEach(pair => {
            const at = pair.indexOf('=');
            if (at > 0) result[pair.slice(0,at).trim()] = pair.slice(at+1).trim();
        });
        return result;
    }

    function num(value, fallback, min, max) {
        if (value === undefined || value === '') return fallback;
        const n = Number(value);
        return Number.isFinite(n) ? Math.max(min, Math.min(max,n)) : fallback;
    }
    function int(value, fallback, min, max) { return Math.floor(num(value,fallback,min,max)); }

    function urlValue(value) {
        let s = String(value).trim();
        if (/^https?%3a%2f%2f/i.test(s)) {
            try { s = decodeURIComponent(s); } catch (_) {}
        }
        s = s.replace(/%7bbytes%7d/gi, '{bytes}');
        if (!/^https?:\/\/[^\s/"?#]+(?:[/?#][^\s"]*)?$/i.test(s)) throw new Error('测速 URL 格式错误');
        return s;
    }

    function api(path, query) {
        return new Promise((resolve,reject) => {
            let settled = false;
            // JSC 不一定有 clearTimeout；计时器到期后检查是否已完成。
            setTimeout(() => {
                if (!settled) { settled = true; reject(new Error('读取 Surge 策略列表超时')); }
            }, 5000);
            try {
                $httpAPI('GET', path, query, res => {
                    if (settled) return;
                    settled = true;
                    if (res && typeof res === 'object') resolve(res);
                    else reject(new Error('Surge 策略列表返回异常'));
                });
            } catch (e) {
                if (!settled) { settled = true; reject(e); }
            }
        });
    }

    async function enumeratePolicies(exclude) {
        let data;
        try {
            data = await api('/v1/policies', { include_external: true });
        } catch (_) {
            data = null;
        }
        // 兼容旧版端点，但禁止通过组名或外部节点名称冒充 identifier。
        if (!data || !Array.isArray(data.proxies)) data = await api('/v1/policies', {});
        if (!Array.isArray(data.proxies)) throw new Error('无法读取 /v1/policies 的 proxies 字段');
        const externalSupported = Array.isArray(data['external-policies']);
        const externalList = externalSupported ? data['external-policies'] : [];
        const groupNames = new Set(Array.isArray(data['policy-groups']) ? data['policy-groups'] : []);
        const builtin = /^(?:DIRECT|REJECT|REJECT-DROP|REJECT-NO-DROP|REJECT-TINYGIF|REJECT-IMG|REJECT-JSON|REJECT-HTML|REJECT-VIDEO|REJECT-AUDIO|COMPATIBILITY|SUBSTITUTE|FAILED)$/i;
        const nodes = [], ids = new Set();
        function add(node) {
            if (ids.has(node.id) || builtin.test(node.name) || (exclude && exclude.test(node.name))) return;
            ids.add(node.id); nodes.push(node);
        }
        data.proxies.forEach(name => {
            if (typeof name === 'string' && name.trim() && !groupNames.has(name)) {
                add({ id: 'local:' + name, name, policy: name, group: '', external: false });
            }
        });
        externalList.forEach(node => {
            if (node && typeof node.name === 'string' && node.name.trim() &&
                typeof node.identifier === 'string' && node.identifier.trim()) {
                add({ id: 'external:' + node.identifier, name: node.name, policy: node.identifier,
                    group: typeof node.group === 'string' ? node.group : '', external: true });
            }
        });
        return { nodes, externalSupported,
            local: nodes.filter(n => !n.external).length,
            external: nodes.filter(n => n.external).length };
    }

    function request(node, url, timeout, binary) {
        const start = Date.now();
        return new Promise((resolve,reject) => {
            // Surge 原生 timeout 单位为秒，不使用 Promise.race 假装取消请求。
            $httpClient.get({
                url, policy: node.policy, timeout,
                'binary-mode': binary,
                'auto-redirect': false,
                'auto-cookie': false,
                headers: { 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' },
            }, (error,response,data) => {
                const ms = Math.max(1, Date.now() - start);
                if (error) return reject(new Error('请求失败或超时'));
                if (!response) return reject(new Error('缺少 HTTP 响应'));
                resolve({ status: Number(response.status ?? response.statusCode),
                    headers: response.headers || {}, bytes: binary ? byteLength(data) : null, ms });
            });
        });
    }

    function byteLength(data) {
        if (!data || typeof data === 'string') return null;
        if (typeof ArrayBuffer === 'undefined') return null;
        if (ArrayBuffer.isView(data) || Object.prototype.toString.call(data) === '[object ArrayBuffer]') return data.byteLength;
        return null;
    }

    function header(headers, name) {
        const key = Object.keys(headers || {}).find(k => k.toLowerCase() === name);
        return key ? String(headers[key]).trim() : '';
    }

    async function pool(items, concurrency, fn) {
        const result = new Array(items.length);
        let i = 0;
        await Promise.all(Array.from({length: Math.min(items.length, concurrency)}, async () => {
            while (i < items.length) {
                const index = i++;
                try { result[index] = await fn(items[index]); }
                catch (_) { result[index] = null; }
            }
        }));
        return result;
    }
    function bySpeed(x,y) { return y.speed - x.speed || x.latency - y.latency; }
    function displayName(n) {
        // 显示原名称及所属外部策略组，不改变 Surge 内的节点名称。
        return (n.external && n.group ? '[' + n.group + '] ' : '') + n.name.replace(/[\r\n]+/g, ' ');
    }
    function timestamp(date) {
        const pad = n => String(n).padStart(2,'0');
        return [date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-') + ' ' +
            [pad(date.getHours()),pad(date.getMinutes()),pad(date.getSeconds())].join(':');
    }
})();
