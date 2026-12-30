const credential = /(?:authorization|authcode|authtoken|bearer|password|passwd|passphrase|passcode|seedphrase|recoveryphrase|recoverycode|backupcode|mnemonic|pincode|secret|token|apikey|accesskey|privatekey|publickey|sshkey|credential|cookie|signature|sessionid|口令|密码|令牌|密钥|秘钥|凭据|验证码|授权码|认证头|私钥|安全码|助记词|备用码|恢复码|助記詞|備用碼|恢復碼)/iu;
const label = /(?:^|[^a-z\d])(?:auth|basic|pin|pwd|otp|jwt|cert|key|pat|sk|pk|rk|ak)(?:$|[^a-z])/iu;

/** 自动标题可能来自输入首行。疑似凭据、路径、命令或补丁整段舍弃，不在清单保留片段。 */
export function sessionDisplayLabel(raw: string | undefined) {
  if (typeof raw !== "string" || raw.length > 240) return;
  const value = raw.trim();
  const text = value.normalize("NFKC");
  if (!text || /[\p{Cc}\p{Cf}\\/=$|;<>@`"{}]/u.test(text)) return;
  if (/(?:^|[\s:])(?:[+-]{2,}|[\w.-]+\s+-{1,2}\w|(?:diff|echo|export|set|exec)\s)/i.test(text)) return;
  if (credential.test(text.replace(/[\s._-]+/g, "")) || label.test(text)) return;
  if (/(?:[A-Za-z\d_-]{32,}|(?:^|\W)(?:sk|pk|key|token)[_-][\w-]{8,}|\bwww\.)/i.test(text)) return;
  return value;
}
