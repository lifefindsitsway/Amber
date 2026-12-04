/**
 * UI copy of the network status line under the sidebar's account card and the route tag of a
 * connection test; keys are dot paths under `network`. The desktop client follows the Windows
 * system proxy and calls it 代理; a server reaches out through the proxy its environment names and
 * calls it 网关. The tooltip sits on the line itself, so its sentences carry no "网络：" label.
 */
export const network = {
  /** The full sentence of each state: the line's tooltip and accessible name. */
  status: {
    systemManual: "系统代理 · {{proxy}}",
    systemManualHttpOnly: "系统代理（仅 HTTP）· {{proxy}}",
    systemManualHttpsOnly: "系统代理（仅 HTTPS）· {{proxy}}",
    pacIgnored: "已忽略 PAC",
    systemOff: "直连（系统代理未开启）",
    pac: "不支持 PAC，请在代理软件中关闭 PAC 模式",
    socks: "不支持 SOCKS，请开启 HTTP 系统代理",
    scheme: "系统代理地址须以 http:// 开头",
    unparsable: "无法识别系统代理设置，不会改为直连",
    readFailed: "无法读取系统代理，沿用上次设置",
    lastFailedSystem: "{{time}}连接系统代理失败，请确认代理软件在运行",
    serverManual: "经网关 · {{proxy}}",
    serverManualHttpOnly: "经网关（仅 HTTP）· {{proxy}}",
    serverManualHttpsOnly: "经网关（仅 HTTPS）· {{proxy}}",
    serverConfigured: "已配置网关",
    serverDirect: "直连",
    serverScheme: "网关地址须以 http:// 开头",
    serverUnparsable: "无法识别网关设置，不会改为直连",
    lastFailedServer: "{{time}}连接网关失败",
    proxyPair: "HTTP {{http}}，HTTPS {{https}}",
    withNote: "{{line}}（{{note}}）",
  },
  /** The sidebar line: a few words beside a mark; the full sentence of `status` is its tooltip. */
  sidebar: {
    proxy: "代理 {{proxy}}",
    proxyHttpOnly: "代理 {{proxy}} · 仅 HTTP",
    proxyHttpsOnly: "代理 {{proxy}} · 仅 HTTPS",
    proxyPair: "代理 · 2 个地址",
    proxyUnsupported: "代理不受支持",
    proxyReadFailed: "代理读取失败",
    proxyFailed: "代理连接失败",
    proxyLastOk: "{{time}}经代理请求成功",
    gateway: "网关 {{proxy}}",
    gatewayHttpOnly: "网关 {{proxy}} · 仅 HTTP",
    gatewayHttpsOnly: "网关 {{proxy}} · 仅 HTTPS",
    gatewayPair: "网关 · 2 个地址",
    gatewayConfigured: "已配置网关",
    gatewayUnsupported: "网关不受支持",
    gatewayReadFailed: "网关读取失败",
    gatewayFailed: "网关连接失败",
    gatewayLastOk: "{{time}}经网关请求成功",
    direct: "直连",
    unknown: "网络状态未知",
    stale: "状态未更新",
    labelSeparator: "；",
  },
  /** The tooltip card: label and value rows under the title. */
  card: {
    title: "网络",
    exit: "出口",
    address: "地址",
    note: "备注",
    recent: "最近",
    systemProxy: "系统代理",
    gateway: "网关",
    gatewayConfigured: "已配置网关",
    systemOff: "系统代理未开启",
    onlyHttp: "仅 HTTP",
    onlyHttps: "仅 HTTPS",
    withScope: "{{address}}（{{scope}}）",
    recentOk: "{{time}}请求成功",
  },
  ago: {
    justNow: "刚刚",
    minutes: "{{n}} 分钟前",
    hours: "{{n}} 小时前",
    days: "{{n}} 天前",
  },
  route: {
    systemProxy: "经系统代理",
    proxy: "经网关",
    direct: "直连",
  },
} as const;
