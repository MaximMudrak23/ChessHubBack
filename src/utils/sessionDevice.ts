export function describeSessionDevice(userAgent: string | undefined) {
    const agent = userAgent ?? '';
    const browser = /\bEdg(?:A|iOS)?\//.test(agent) ? 'Edge'
        : /\b(?:OPR|OPT)\//.test(agent) ? 'Opera'
        : /\bSamsungBrowser\//.test(agent) ? 'Samsung Internet'
        : /\b(?:Firefox|FxiOS)\//.test(agent) ? 'Firefox'
        : /\b(?:Chrome|HeadlessChrome|CriOS)\//.test(agent) ? 'Chrome'
        : /\bVersion\/.*\bSafari\//.test(agent) ? 'Safari'
        : 'Unknown browser';
    const os = /\bAndroid\b/.test(agent) ? 'Android'
        : /\b(?:iPhone|iPad|iPod)\b/.test(agent) ? 'iOS'
        : /\bWindows\b/.test(agent) ? 'Windows'
        : /\bMacintosh\b/.test(agent) ? 'macOS'
        : /\bCrOS\b/.test(agent) ? 'ChromeOS'
        : /\bLinux\b/.test(agent) ? 'Linux'
        : null;
    return os ? `${browser} on ${os}` : browser;
}
