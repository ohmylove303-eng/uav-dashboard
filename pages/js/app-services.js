(function () {
    const create = () => {
        const credentialNames = new Set([
            'key', 'apikey', 'token', 'accesstoken', 'authorization', 'password', 'secret',
            'vworldkey', 'vworldapikey', 'vworlddataapikey', 'vworldofficialdataapikey',
            'nextpublicvworldapikey', 'vitevworldapikey', 'xvworldkey', 'xvworldapikey'
        ]);
        const normalizeName = (name) => String(name || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
        const isCredentialName = (name) => credentialNames.has(normalizeName(name));
        const credentialInValue = (value) => {
            if (Array.isArray(value)) {
                for (const item of value) {
                    const match = credentialInValue(item);
                    if (match) return match;
                }
                return null;
            }
            if (!value || typeof value !== 'object') return null;
            for (const [name, entry] of Object.entries(value)) {
                if (isCredentialName(name)) return name;
                const match = credentialInValue(entry);
                if (match) return match;
            }
            return null;
        };
        const jsonResponse = (payload, status) => new Response(JSON.stringify(payload), {
            status,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
        });
        const policyResponse = (path, options = {}) => {
            const url = new URL(path, 'https://browser-adapter.invalid');
            const headers = new Headers(options.headers || {});
            let bodyCredential = null;
            try {
                const text = typeof options.body === 'string' ? options.body.trim() : '';
                bodyCredential = text && /^[{[]/.test(text) ? credentialInValue(JSON.parse(text)) : null;
            } catch {}
            if ([...url.searchParams.keys()].some(isCredentialName) || [...headers.keys()].some(isCredentialName) || bodyCredential) {
                return jsonResponse({ error: 'client_vworld_key_not_allowed' }, 400);
            }
            const method = String(options.method || 'GET').toUpperCase();
            if (url.pathname === '/api/building-footprint/cache' && !['GET', 'HEAD'].includes(method)) {
                return jsonResponse({ error: 'public_cache_write_not_allowed' }, 405);
            }
            return null;
        };
        const buildPrimaryUrl = (path) => {
            const runtimeConfig = window.__UAV_RUNTIME_CONFIG__ || {};
            const localRuntime = ['127.0.0.1', 'localhost'].includes(window.location.hostname)
                || String(window.location.protocol || '').toLowerCase() === 'file:';
            const localBase = String(runtimeConfig.LOCAL_HTTP_API_BASE || runtimeConfig.LOCAL_API_BASE || '').replace(/\/+$/, '');
            return localRuntime && localBase && /^\/(api\/|health$)/.test(path) ? `${localBase}${path}` : path;
        };
        const fetchApiWithFallback = async (path, options = {}) => {
            const blocked = policyResponse(path, options);
            if (blocked) return blocked;
            const target = buildPrimaryUrl(path);
            const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 70000;
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            let response;
            try {
                response = await fetch(target, { ...options, signal: controller.signal });
            } catch (error) {
                return jsonResponse({
                    error: 'adapter_transport_error',
                    reason: String(error?.name || 'fetch_failed'),
                    source_chain: ['browser_adapter']
                }, 502);
            } finally {
                clearTimeout(timeoutId);
            }
            const contentType = String(response.headers.get('content-type') || '');
            if (/\/api\/vworld-wms\b/.test(path) && contentType.toLowerCase().startsWith('image/')) return response;
            const text = await response.text();
            try {
                if (!/json/i.test(contentType)) throw new Error('non-json content type');
                const parsed = JSON.parse(text);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('non-object JSON');
            } catch {
                return jsonResponse({ error: 'upstream_non_json', reason: 'browser_adapter_contract_violation', source_chain: ['render'] }, 502);
            }
            return new Response(text, { status: response.status, headers: response.headers });
        };
        const fetchJsonWithApiFallback = async (path, options = {}) => {
            const response = await fetchApiWithFallback(path, options);
            return response.json();
        };
        const mapWeatherCodeToLabel = (code) => {
            const labels = { 0: '맑음', 1: '대체로 맑음', 2: '부분 흐림', 3: '흐림', 45: '안개', 48: '착빙 안개', 51: '약한 이슬비', 61: '약한 비', 63: '비', 65: '강한 비', 71: '약한 눈', 80: '소나기', 95: '뇌우' };
            return labels[Number(code)] || `기상코드 ${Number(code)}`;
        };
        const getWeatherWithResilience = (lat, lon, selectionId) => {
            const reference = selectionId ? '&selection_id=' + encodeURIComponent(selectionId) + '&include_reference=true' : '';
            return fetchJsonWithApiFallback(`/api/weather?lat=${lat}&lon=${lon}${reference}`, { cache: 'no-store' });
        };
        const fetchWeatherDirect = getWeatherWithResilience;
        const fetchKpIndexDirect = async (lat, lon) => {
            const payload = await getWeatherWithResilience(lat, lon);
            const kp = payload?.weather?.kp_index ?? payload?.kp_index;
            return Number.isFinite(kp) ? kp : null;
        };
        const evaluateFlightLocally = (payload) => fetchJsonWithApiFallback('/api/evaluate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
        });

        return {
            fetchApiWithFallback,
            fetchJsonWithApiFallback,
            mapWeatherCodeToLabel,
            fetchKpIndexDirect,
            fetchWeatherDirect,
            getWeatherWithResilience,
            evaluateFlightLocally
        };
    };

    window.AppServices = { create };
})();
