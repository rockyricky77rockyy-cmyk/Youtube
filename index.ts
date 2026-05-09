import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { Innertube, UniversalCache } from "npm:youtubei.js";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
};

// Lazy-load the Web client to save memory.
let ytWeb: Innertube | null = null;

// Intercepts Google's HLS playlist URLs and routes them back to your Railway instance
function rewriteManifest(manifestText: string, currentHostPath: string): string {
  const lines = manifestText.split('\n');
  return lines.map(line => {
    const trimmed = line.trim();
    if (trimmed.startsWith('https://')) {
      return `${currentHostPath}?proxyChunk=${encodeURIComponent(trimmed)}`;
    }
    return line;
  }).join('\n');
}

const handler = async (req: Request): Promise<Response> => {
  // Handle CORS Preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const url = new URL(req.url);
  const id = url.searchParams.get('id');
  const proxyChunk = url.searchParams.get('proxyChunk');
  const basePath = `${url.origin}${url.pathname}`;

  // =================================================================
  // STRATEGY A: LIGHTWEIGHT CHUNK PROXY (Intercepts HLS segments)
  // =================================================================
  if (req.method === 'GET' && proxyChunk) {
    try {
      const chunkResponse = await fetch(proxyChunk, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.5 Mobile/15E148 Safari/604.1'
        }
      });

      const contentType = chunkResponse.headers.get('content-type') || 'application/octet-stream';
      const responseHeaders = new Headers(corsHeaders);
      responseHeaders.set('Content-Type', contentType);

      if (contentType.includes('mpegurl') || contentType.includes('m3u8') || proxyChunk.includes('.m3u8')) {
        const text = await chunkResponse.text();
        return new Response(rewriteManifest(text, basePath), { status: 200, headers: responseHeaders });
      }

      return new Response(chunkResponse.body, { status: chunkResponse.status, headers: responseHeaders });

    } catch (err: any) {
      return new Response(`Chunk proxy error: ${err?.message}`, { status: 500, headers: corsHeaders });
    }
  }

  // =================================================================
  // STRATEGY B: DIRECT VIDEO PROXY & HLS INIT
  // =================================================================
  if (req.method === 'GET' && id) {
    try {
      if (!ytWeb) {
        ytWeb = await Innertube.create({ cache: new UniversalCache(false) });
      }

      // 1. Try fetching standard combined formats via TV Waterfall
      let info;
      try {
        info = await ytWeb.getBasicInfo(id, { client: 'TV' });
      } catch (e) {
        try { info = await ytWeb.getBasicInfo(id, { client: 'YTMUSIC' }); } 
        catch (e2) {
          try { info = await ytWeb.getBasicInfo(id, { client: 'ANDROID' }); } 
          catch (e3) { info = await ytWeb.getBasicInfo(id, { client: 'IOS' }); }
        }
      }

      if (!info || !info.streaming_data) {
        throw new Error("No streaming data found. YouTube has blocked this server's IP address, or the video is heavily DRM protected.");
      }

      // Check if an HLS Manifest bypass is available (highly stable for cloud proxies)
      if (info.streaming_data?.hls_manifest_url) {
        const manifestRes = await fetch(info.streaming_data.hls_manifest_url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X)' }
        });
        const manifestText = await manifestRes.text();
        const headers = new Headers(corsHeaders);
        headers.set('Content-Type', 'application/vnd.apple.mpegurl');
        return new Response(rewriteManifest(manifestText, basePath), { status: 200, headers });
      }
      
      // Otherwise, fall back to direct MP4 streaming
      let format;
      try { format = info.chooseFormat({ type: 'video+audio', quality: 'best' }); } 
      catch (fe) { format = null; }

      if (!format || !format.url) {
        return new Response("No combined MP4 stream available.", { status: 404, headers: corsHeaders });
      }

      const fetchHeaders = new Headers();
      const clientRange = req.headers.get('range');
      if (clientRange) fetchHeaders.set('range', clientRange);

      const videoResponse = await fetch(format.url, { headers: fetchHeaders });
      const responseHeaders = new Headers(corsHeaders);
      responseHeaders.set('Content-Type', 'video/mp4');
      responseHeaders.set('Accept-Ranges', 'bytes'); 
      
      if (videoResponse.headers.has('content-length')) responseHeaders.set('Content-Length', videoResponse.headers.get('content-length')!);
      if (videoResponse.headers.has('content-range')) responseHeaders.set('Content-Range', videoResponse.headers.get('content-range')!);

      return new Response(videoResponse.body, { status: videoResponse.status, headers: responseHeaders });

    } catch (err: any) {
      console.error("Proxy Error:", err);
      return new Response(err?.message || "Error proxying stream", { status: 500, headers: corsHeaders });
    }
  }

  // =================================================================
  // POST ROUTE: JSON API (Search, Home, Explore)
  // =================================================================
  if (req.method === 'POST') {
    try {
      const body = await req.json();
      const { action, query, id } = body;

      if (!ytWeb) {
        ytWeb = await Innertube.create({ cache: new UniversalCache(false) });
      }

      if (action === 'stream') {
        if (!id) throw new Error('Video ID is required.');
        // Simplified fallback fetch logic for metadata API
        const info = await ytWeb.getBasicInfo(id, { client: 'IOS' });
        const streamUrl = info.streaming_data?.hls_manifest_url || null;
        if (!streamUrl) throw new Error("No stream found.");
        return new Response(JSON.stringify({ success: true, data: { id, streamUrl, streamType: "hls" } }), { 
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
        });
      }

      if (action === 'home') {
        const homeFeed = await ytWeb.getHomeFeed();
        return new Response(JSON.stringify({ success: true, data: homeFeed?.videos || [] }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      if (action === 'search') {
        if (!query) throw new Error('Query required.');
        const searchResults = await ytWeb.search(query);
        return new Response(JSON.stringify({ success: true, data: searchResults?.videos || [] }), {
          status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      return new Response(JSON.stringify({ success: false, error: 'Invalid action.' }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });

    } catch (error: any) {
      return new Response(JSON.stringify({ success: false, error: error?.message || 'Server error' }), {
        status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }
  }

  return new Response(JSON.stringify({ success: false, error: 'Method not allowed or missing ?id=' }), { 
    status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
  });
};

// CRITICAL FOR RAILWAY: Bind explicitly to 0.0.0.0 and dynamically grab the injected PORT env variable
const port = parseInt(Deno.env.get("PORT") || "8000");
serve(handler, { hostname: "0.0.0.0", port });
console.log(`🦕 Deno Proxy booting up on port ${port}...`);