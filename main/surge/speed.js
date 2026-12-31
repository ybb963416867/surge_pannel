/**
 * Sub-Store 节点下载测速、标记和排序（Surge / Loon / Egern）
 *
 * 基于用户提供的 xream 节点测速娱乐版思路重新整理。
 * 原项目说明：https://t.me/zhetengsha/1258
 *
 * 节点操作 -> 脚本操作。可粘贴完整源码，或使用脚本链接并附加 #参数=值&...
 * 参数（未配置时使用以下默认值）：
 *   url                    https://speed.cloudflare.com/__down?bytes={bytes}
 *                          {bytes} 替换为此次实际请求的字节数；无占位符视为固定文件。
 *   size                   4       固定下载大小，MiB
 *   timeout                8000    单次请求超时，ms
 *   retries                0       单阶段重试次数
 *   retry_delay            1000    重试基础间隔，ms
 *   concurrency            3       节点任务并发数
 *   adaptive               false   自适应下载（仅 {bytes} 模板可用）
 *   min_size               0.5     初测大小，MiB
 *   max_size               8       自适应单阶段上限，MiB
 *   samples                1       每个节点最多测几轮；多轮取成功结果中位数
 *   show_speed             true    在名称中显示速度
 *   show_failed            true    标记失败状态
 *   precision              1       显示小数位数，0~3
 *   speed_unit             Mbps    Mbps（显示 M）或 MB/s（显示 MB/s）
 *   keep_failed            true    是否保留测速失败节点
 *   keep_incompatible      true    是否保留当前平台无法转换的节点
 *   include_unsupported_proxy false 传递平台非官方支持的协议
 *   cache                  false   使用缓存（需要 ProxyUtils.hex_md5 与 scriptResourceCache）
 *   cache_ttl              21600   成功缓存秒数
 *   failed_ttl             300     失败/粗测回退结果缓存秒数
 *   disable_failed_cache   true    不使用或写入失败缓存
 *   cache_scope            ""      自定义缓存域，如 mac-home / iphone-5g
 *   expected_bytes         0       固定地址的期望实际字节数，0 表示按响应实际字节数
 *
 * _speed 统一为 Mbps（未四舍五入）；失败为 null，不等于零速。
 * 成功节点按速度降序；失败节点靠后，保持原相对顺序。
 * 仅测下载请求的端到端平均吞吐，不是链路的峰值带宽。
 */
async function operator(proxies = [], targetPlatform, context) {
    const $ = $substore;
    const args = typeof $arguments === 'object' && $arguments ? $arguments : {};
    const env = $.env || {};
    const target = env.isLoon ? 'Loon' : env.isEgern ? 'Egern' : env.isSurge ? 'Surge' : null;
    if (!target) throw new Error('本脚本仅支持 Surge、Loon、Egern 运行环境');

    const MiB = 1024 * 1024;
    const defaultURL = 'https://speed.cloudflare.com/__down?bytes={bytes}';
    let urlTemplate = String(args.url || defaultURL).trim();
    // 兼容参数已经被解码，以及仍为完整 URL 编码字符串的情况。
    if (/^https?%3a%2f%2f/i.test(urlTemplate)) {
        try {
            urlTemplate = decodeURIComponent(urlTemplate);
        } catch (_) {
        }
    }
    // 也兼容 URL 参数中的占位符仍处于百分号编码状态。
    urlTemplate = urlTemplate.replace(/%7Bbytes%7D/gi, '{bytes}');
    if (!/^https?:\/\/[^\s/]+/i.test(urlTemplate)) {
        throw new Error('url 必须是有效的 HTTP(S) 下载地址');
    }

    const dynamicURL = urlTemplate.includes('{bytes}');
    const opts = {
        size: number('size', 4, 0.0625, 16),
        timeout: integer('timeout', 8000, 1000, 120000),
        retries: integer('retries', 0, 0, 5),
        retryDelay: integer('retry_delay', 1000, 0, 60000),
        concurrency: integer('concurrency', 3, 1, 20),
        adaptive: bool('adaptive', false) && dynamicURL,
        minSize: number('min_size', 0.5, 0.0625, 16),
        maxSize: number('max_size', 8, 0.0625, 16),
        samples: integer('samples', 1, 1, 5),
        showSpeed: bool('show_speed', true),
        showFailed: bool('show_failed', true),
        precision: integer('precision', 1, 0, 3),
        keepFailed: bool('keep_failed', true),
        keepIncompatible: bool('keep_incompatible', true),
        includeUnsupported: bool('include_unsupported_proxy', false),
        cacheEnabled: bool('cache', false),
        cacheTTL: integer('cache_ttl', 21600, 0, 604800) * 1000,
        failedTTL: integer('failed_ttl', 300, 0, 86400) * 1000,
        disableFailedCache: bool('disable_failed_cache', true),
        cacheScope: String(args.cache_scope || ''),
        expectedBytes: integer('expected_bytes', 0, 0, 256 * MiB),
        unit: String(args.speed_unit || 'Mbps').trim().toLowerCase(),
    };
    if (opts.minSize > opts.maxSize) {
        throw new Error('min_size 不能大于 max_size');
    }
    if (!['mbps', 'mb/s'].includes(opts.unit)) {
        throw new Error('speed_unit 仅支持 Mbps 或 MB/s');
    }
    if (bool('adaptive', false) && !dynamicURL) {
        log('固定文件地址不支持自适应大小，已按实际响应字节数进行固定测速。');
    }

    const cache = typeof scriptResourceCache !== 'undefined' ? scriptResourceCache : null;
    // MD5 只做缓存索引，不用作加密或身份验证；避免把节点密码直接写进键名。
    const hash = typeof ProxyUtils.hex_md5 === 'function'
        ? value => ProxyUtils.hex_md5(value)
        : null;
    if (opts.cacheEnabled && (!cache || !hash)) {
        log('缓存 API 或哈希函数不可用，本次禁用缓存。');
        opts.cacheEnabled = false;
    }
    const networkScope = getNetworkScope();
    const result = new Array(proxies.length);
    const started = Date.now();
    let cursor = 0;
    let requestCount = 0;
    let receivedBytes = 0;
    let cacheHits = 0;

    log('开始下载测速：' + proxies.length + ' 节点，并发 ' + opts.concurrency +
        '，' + (opts.adaptive ? '自适应' : '固定') + '模式');

    await Promise.all(Array.from(
        {length: Math.min(opts.concurrency, proxies.length)},
        async () => {
            while (cursor < proxies.length) {
                const index = cursor++;
                const proxy = proxies[index];
                try {
                    result[index] = await check(proxy, index);
                } catch (_) {
                    // 单节点任意异常不影响整体返回，不将失败当成 0 Mbps。
                    result[index] = entry(proxy, index, {status: 'failed'});
                    log('[' + proxy.name + '] FAILED');
                }
            }
        }
    ));

    const ordered = result.filter(Boolean).filter(item =>
        item.status === 'unsupported' ? opts.keepIncompatible :
            item.status === 'success' ? true : opts.keepFailed
    ).sort((a, b) => {
        const aOK = a.status === 'success', bOK = b.status === 'success';
        if (aOK !== bOK) return aOK ? -1 : 1;
        if (aOK && a.speed !== b.speed) return b.speed - a.speed;
        return a.index - b.index;
    });

    const success = result.filter(x => x && x.status === 'success').length;
    const unsupported = result.filter(x => x && x.status === 'unsupported').length;
    const failed = proxies.length - success - unsupported;
    log('测速完成：输入 ' + proxies.length + '，输出 ' + ordered.length +
        '，成功 ' + success + '，失败 ' + failed + '，不兼容 ' + unsupported +
        '，缓存命中 ' + cacheHits + '，请求 ' + requestCount +
        '，已读取响应 ' + (receivedBytes / MiB).toFixed(2) + ' MiB' +
        '（不包含失败请求的部分流量及协议开销），耗时 ' +
        ((Date.now() - started) / 1000).toFixed(2) + 's');
    return ordered.map(item => item.proxy);

    // ----------------------- 节点测速 -----------------------

    async function check(proxy, index) {
        let descriptor;
        try {
            // 某些转换器可能修改输入，所以使用副本。
            const input = JSON.parse(JSON.stringify(proxy));
            const options = {'include-unsupported-proxy': opts.includeUnsupported};
            const produced = ProxyUtils.produce([input], target,
                target === 'Egern' ? 'internal' : undefined, options);
            descriptor = target === 'Egern'
                ? (Array.isArray(produced) && produced[0] ? JSON.stringify(produced[0]) : '')
                : (typeof produced === 'string' ? produced.trim() : '');
            if (!descriptor) throw new Error('unsupported');
        } catch (_) {
            log('[' + proxy.name + '] UNSUPPORTED');
            return entry(proxy, index, {status: 'unsupported'});
        }

        const key = cacheKey(proxy);
        const cached = getCache(key);
        if (cached) {
            cacheHits++;
            log('[' + proxy.name + '] 使用测速缓存');
            return entry(proxy, index, cached, true);
        }

        const measured = [];
        let failure = 'failed';
        for (let i = 0; i < opts.samples; i++) {
            try {
                measured.push(await measureRound(descriptor));
            } catch (error) {
                failure = classify(error);
            }
        }

        if (measured.length === 0) {
            const data = {status: failure, timestamp: Date.now()};
            if (!opts.disableFailedCache) setCache(key, data, opts.failedTTL);
            log('[' + proxy.name + '] ' + failure.toUpperCase());
            return entry(proxy, index, data);
        }

        measured.sort((a, b) => a.speed - b.speed);
        const middle = Math.floor(measured.length / 2);
        const speed = measured.length % 2
            ? measured[middle].speed
            : (measured[middle - 1].speed + measured[middle].speed) / 2;
        const data = {
            status: 'success',
            speed,
            estimated: measured.length < opts.samples || measured.some(x => x.estimated),
            samples: measured.length,
            bytes: measured.reduce((sum, x) => sum + x.bytes, 0),
            duration: measured.reduce((sum, x) => sum + x.duration, 0),
            timestamp: Date.now(),
        };
        setCache(key, data, data.estimated ? Math.min(opts.cacheTTL, opts.failedTTL) : opts.cacheTTL);
        log('[' + proxy.name + '] ' + speed.toFixed(2) + ' Mbps' +
            (data.estimated ? '（粗测/部分样本）' : ''));
        return entry(proxy, index, data);
    }

    async function measureRound(descriptor) {
        if (!opts.adaptive) {
            return requestWithRetry(descriptor, toBytes(opts.size));
        }
        const pilotBytes = toBytes(opts.minSize);
        const pilot = await requestWithRetry(descriptor, pilotBytes);
        // 先粗测，再按速度选择第二阶段大小，避免固定大文件淘汰低速节点。
        if (pilot.speed < 5) return {...pilot, estimated: true};

        const nextSize = pilot.speed < 50 ? 2 : pilot.speed < 100 ? 4 : 8;
        const nextBytes = toBytes(Math.min(opts.maxSize, Math.max(opts.minSize, nextSize)));
        if (nextBytes <= pilotBytes) return pilot;
        try {
            return await requestWithRetry(descriptor, nextBytes);
        } catch (_) {
            // 第二阶段超时/异常时，保留第一阶段经校验的实测值。
            return {...pilot, estimated: true};
        }
    }

    async function requestWithRetry(descriptor, bytes) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await download(descriptor, bytes);
            } catch (error) {
                if (attempt >= opts.retries) throw error;
                if (opts.retryDelay > 0) await $.wait(opts.retryDelay * (attempt + 1));
            }
        }
    }

    async function download(descriptor, bytes) {
        const url = dynamicURL ? urlTemplate.replace(/\{bytes\}/g, String(bytes)) : urlTemplate;
        const t0 = Date.now();
        requestCount++;
        const response = await $.http.get({
            url,
            timeout: opts.timeout, // Sub-Store 统一使用毫秒
            'policy-descriptor': descriptor,
            node: descriptor,
            'binary-mode': true,
            headers: {
                'User-Agent': 'Mozilla/5.0',
                'Accept': '*/*',
                'Accept-Encoding': 'identity',
                'Cache-Control': 'no-cache',
            },
            'auto-cookie': false,
        });
        const elapsed = Math.max(1, Date.now() - t0);
        const status = Number(response && (response.statusCode ?? response.status));
        const actual = binaryLength(response);
        if (actual !== null) receivedBytes += actual;
        if (status !== 200) throw tagged('invalid_response', 'HTTP status');
        const encoding = header(response.headers, 'content-encoding').toLowerCase();
        if (encoding && encoding !== 'identity') throw tagged('invalid_response', 'compressed response');
        const contentType = header(response.headers, 'content-type').toLowerCase();
        if (/^(text\/html|application\/xhtml\+xml)(?:;|$)/.test(contentType)) {
            throw tagged('invalid_response', 'HTML response');
        }
        if (actual === null) throw tagged('no_binary', 'binary response unavailable');
        if (actual <= 0) throw tagged('invalid_response', 'empty response');
        const expected = dynamicURL ? bytes : opts.expectedBytes;
        if (expected > 0 && actual !== expected) {
            throw tagged('invalid_response', 'download size mismatch');
        }
        const contentLength = header(response.headers, 'content-length');
        if (/^\d+$/.test(contentLength) && Number(contentLength) !== actual) {
            throw tagged('invalid_response', 'content-length mismatch');
        }
        const speed = actual * 8 / 1000000 / (elapsed / 1000);
        if (!Number.isFinite(speed) || speed <= 0) throw tagged('invalid_response', 'invalid speed');
        return {speed, bytes: actual, duration: elapsed, estimated: false};
    }

    // ----------------------- 缓存 -----------------------

    function cacheKey(proxy) {
        if (!opts.cacheEnabled) return null;
        try {
            // 排除名称、订阅来源、测速等运行时元数据；保留可能影响连接的解析字段。
            const identity = {};
            for (const key of Object.keys(proxy)) {
                if (/^(name|collectionName|subName|id)$/i.test(key)) continue;
                if (key.startsWith('_') && !/^_(resolved|resolved_ips|ipv4|ipv6|ip|ip4p|domain|qx_obfs_http|no-resolve)$/i.test(key)) continue;
                identity[key] = proxy[key];
            }
            const material = stableJSON({
                target, networkScope, scope: opts.cacheScope, urlTemplate,
                size: opts.size, adaptive: opts.adaptive, minSize: opts.minSize,
                maxSize: opts.maxSize, samples: opts.samples, concurrency: opts.concurrency,
                timeout: opts.timeout, retries: opts.retries, retryDelay: opts.retryDelay,
                expectedBytes: opts.expectedBytes, includeUnsupported: opts.includeUnsupported,
                identity,
            });
            return 'surge-speed:strict-1:' + hash(material);
        } catch (_) {
            return null;
        }
    }

    function getCache(key) {
        if (!key) return null;
        try {
            const data = cache.get(key);
            if (!data || !Number.isFinite(data.timestamp)) return null;
            const age = Date.now() - data.timestamp;
            if (age < 0) return null;
            if (data.status === 'success' && Number.isFinite(data.speed) && data.speed > 0) {
                const ttl = data.estimated ? Math.min(opts.cacheTTL, opts.failedTTL) : opts.cacheTTL;
                return ttl > 0 && age < ttl ? data : null;
            }
            if (opts.disableFailedCache || !['failed', 'timeout', 'invalid_response', 'no_binary'].includes(data.status)) return null;
            return opts.failedTTL > 0 && age < opts.failedTTL ? data : null;
        } catch (_) {
            return null;
        }
    }

    function setCache(key, data, ttl) {
        if (!key || ttl <= 0) return;
        try {
            cache.set(key, data, ttl);
        } catch (_) {
            // 缓存写入失败不影响节点输出。
            log('测速缓存写入失败，仍保留本次结果。');
        }
    }

    function getNetworkScope() {
        try {
            const network = typeof $network !== 'undefined' ? $network : null;
            const runtime = typeof $environment !== 'undefined' ? $environment : {};
            const device = [runtime.system || '', runtime['device-model'] || ''];
            if (!network) return stableJSON({device, network: 'unknown'});
            const wifi = network.wifi || {};
            const v4 = network.v4 || {};
            const v6 = network.v6 || {};
            const cell = network['cellular-data'] || {};
            const connection = wifi.ssid
                ? {wifi: wifi.ssid, router: v4.primaryRouter || ''}
                : {
                    carrier: cell.carrier || '', radio: cell.radio || '',
                    interface: v4.primaryInterface || v6.primaryInterface || '',
                    router: v4.primaryRouter || ''
                };
            return stableJSON({device, connection});
        } catch (_) {
            return 'unknown';
        }
    }

    // ----------------------- 输出 -----------------------

    function entry(proxy, index, data, cached = false) {
        const ok = data.status === 'success';
        const raw = ok ? data.speed : null;
        const speedUnit = opts.unit === 'mbps' ? 'M' : 'MB/s';
        const displaySpeed = ok ? (opts.unit === 'mbps' ? raw : raw / 8) : null;
        const label = ok
            ? (opts.showSpeed ? '[' + displaySpeed.toFixed(opts.precision) + ' ' + speedUnit + ']' : '')
            : (opts.showFailed ? '[' + ({
                timeout: 'TIMEOUT',
                unsupported: 'UNSUPPORTED',
                no_binary: 'NO-BINARY',
                invalid_response: 'INVALID-RESPONSE',
                failed: 'FAILED',
            }[data.status] || 'FAILED') + ']' : '');

        return {
            index,
            status: data.status,
            speed: raw,
            proxy: {
                ...proxy,
                name: markName(proxy, label),
                _speed: raw,
                _speedStatus: data.status,
                _speedEstimated: ok && Boolean(data.estimated),
                _speedSamples: ok ? data.samples || 1 : 0,
                _speedTimestamp: data.timestamp || Date.now(),
                _speedCached: cached,
            },
        };
    }

    function markName(proxy, label) {
        // 只清除本脚本的前缀（含历史原版 [28 M]），保留机场、地区和延迟标签。
        const speedPrefix = /^(?:\[(?:\d+(?:\.\d+)?\s*(?:M|Mbps|MB\/s)|TIMEOUT|UNSUPPORTED|NO-BINARY|INVALID-RESPONSE|FAILED)\]\s*)+/i;
        let name = String(proxy.name || '').trim().replace(speedPrefix, '');
        const airports = [proxy._subDisplayName, proxy._subName].filter(Boolean);
        const airport = airports.find(x => name.startsWith('[' + x + ']'));
        let prefix = '';
        if (airport) {
            prefix = '[' + airport + ']';
            name = name.slice(prefix.length).trimStart().replace(speedPrefix, '');
        } else {
            // 兼容之前已输出过的订阅：元数据可能丢失，但机场标记仍在名称中。
            const firstTag = name.match(/^(\[[^\]\r\n]+\])\s*/);
            if (firstTag && speedPrefix.test(name.slice(firstTag[0].length))) {
                prefix = firstTag[1];
                name = name.slice(firstTag[0].length).replace(speedPrefix, '');
            }
        }
        return [prefix, label, name].filter(Boolean).join(' ');
    }

    // ----------------------- 工具 -----------------------

    function bool(key, fallback) {
        const value = args[key];
        if (value === undefined || value === null || value === '') return fallback;
        if (typeof value === 'boolean') return value;
        const s = String(value).trim().toLowerCase();
        if (['true', '1', 'yes', 'on'].includes(s)) return true;
        if (['false', '0', 'no', 'off'].includes(s)) return false;
        return fallback;
    }

    function number(key, fallback, min, max) {
        const value = args[key];
        if (value === '' || value === undefined || value === null) return fallback;
        const n = Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    }

    function integer(key, fallback, min, max) {
        return Math.floor(number(key, fallback, min, max));
    }

    function toBytes(size) {
        return Math.round(size * MiB);
    }

    function binaryLength(response) {
        if (!response) return null;
        const candidates = [response.bodyBytes, response.body, response.data];
        for (const body of candidates) {
            if (body == null || typeof body === 'string') continue;
            if (typeof ArrayBuffer !== 'undefined') {
                if (ArrayBuffer.isView(body)) return body.byteLength;
                if (Object.prototype.toString.call(body) === '[object ArrayBuffer]') return body.byteLength;
            }
        }
        // 不把 Content-Length、字符串长度或请求体积当成真实下载 bytes。
        return null;
    }

    function header(headers, name) {
        if (!headers) return '';
        let value;
        if (typeof headers.get === 'function') value = headers.get(name);
        else if (Array.isArray(headers)) {
            const row = headers.find(x => String(x.field || x.name || '').toLowerCase() === name);
            value = row && row.value;
        } else {
            const key = Object.keys(headers).find(x => x.toLowerCase() === name);
            if (key) value = headers[key];
        }
        return Array.isArray(value) ? String(value[0] ?? '').trim() : String(value ?? '').trim();
    }

    function tagged(code, message) {
        const error = new Error(message);
        error.speedStatus = code;
        return error;
    }

    function classify(error) {
        if (error && error.speedStatus) return error.speedStatus;
        const message = String(error && (error.message || error) || '');
        return /timeout|timed?\s*out|超时/i.test(message) ? 'timeout' : 'failed';
    }

    function stableJSON(value) {
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) return '[' + value.map(x => stableJSON(x) ?? 'null').join(',') + ']';
        return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined)
            .map(k => JSON.stringify(k) + ':' + stableJSON(value[k])).join(',') + '}';
    }

    function log(message) {
        try {
            $.info(message);
        } catch (_) {
        }
    }
}
