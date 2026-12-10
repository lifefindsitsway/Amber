/**
 * UI copy of the instance-wide sections only the administrator reaches (the outbound allowlist
 * and the credential reset), shown in the settings; keys are dot paths under `admin`.
 */
export const admin = {
  users: {
    /** The first administrator's password on the setup page. */
    passwordTooShort: "密码至少 {{min}} 个字符",
  },
  network: {
    intro: "默认禁止访问内网、回环与云 metadata 等地址。确需访问（如内网自建中转站）时，在此逐条放行精确的 origin。实际能否访问还取决于服务器的防火墙与网络策略。",
    label: "允许的 origin（每行一个，形如 https://relay.example:8443）",
    hint: "只接受 scheme://host[:port]，不支持通配符、网段或路径。",
    saved: "已保存 {{count}} 条",
  },
  credentials: {
    intro: "当主密钥丢失或无法解密已保存的凭据时，可重置全部凭据：删除所有用户保存的 API Key 与平台登录信息，内容库不受影响。",
    action: "重置全部凭据",
    confirmTitle: "重置全部凭据？",
    confirm: "所有用户的 AI 模型 Key、语音转写 Key 与平台登录信息将被删除且无法恢复，之后需逐一重新填写。内容、字幕与总结不受影响。",
    done: "已于 {{time}} 重置全部凭据",
    rotateFailed: "凭据已重置，但更新系统凭据管理器中的主密钥失败。当前状态是一致的，可以继续使用；稍后可重试，或重启 Amber。",
    rotateRetry: "重试更新主密钥",
  },
} as const;
