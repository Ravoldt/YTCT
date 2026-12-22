// Android share targets can receive the URL alone, or embedded in a title/text share.
export function parseVideo(...parts) {
  for (const part of parts) {
    const links = String(part || '').slice(0, 8192).match(/https?:\/\/[^\s<>"']+/gi) || [];
    for (const link of links) {
      let u;
      try { u = new URL(link.replace(/[),.;!\]]+$/, '')); } catch { continue; }
      if (u.username || u.password || u.port) continue;
      const short = u.hostname === 'youtu.be';
      if (!short && !['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(u.hostname)) continue;
      const id = short ? u.pathname.slice(1) : u.pathname === '/watch' ? u.searchParams.get('v')
        : /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(u.pathname)?.[1];
      if (!/^[\w-]{11}$/.test(id || '')) continue;
      const time = u.searchParams.get('t') || u.searchParams.get('start') || new URLSearchParams(u.hash.slice(1)).get('t');
      const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(time || '');
      const seconds = match ? Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0) : 0;
      return { video: id, seconds: seconds <= 604800 ? seconds : 0 };
    }
  }
  return null;
}
