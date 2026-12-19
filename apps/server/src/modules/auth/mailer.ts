/**
 * 密码重置邮件（M7-1）：SMTP 可配。
 *
 * - 设置 `SMTP_URL`（如 smtp://user:pass@smtp.example.com:587）时通过 nodemailer 发送；
 * - 未配置时本地开发只写请求日志，不泄露重置 token 或邮箱验证码；
 * - 测试注入 Mailer，避免真实发信。
 */

import { createTransport, type Transporter } from 'nodemailer';

export interface PasswordResetMail {
  to: string;
  name: string;
  token: string;
  expiresAt: string;
  resetUrl?: string;
}

export interface TeamInviteMail {
  to: string;
  teamName: string;
  role: string;
  invitedBy: string;
  token: string;
  expiresAt: string;
  acceptUrl?: string;
}

export interface EmailVerificationMail {
  to: string;
  name: string;
  token: string;
  expiresAt: string;
  verifyUrl?: string;
}

export interface Mailer {
  sendPasswordReset(mail: PasswordResetMail): Promise<void>;
  sendEmailVerification(mail: EmailVerificationMail): Promise<void>;
  /** 团队邀请（M7-2）：token 只应通过邮件发给受邀者，不在 API 响应里返回（生产）。 */
  sendTeamInvite?(mail: TeamInviteMail): Promise<void>;
}

export interface SmtpMailerOptions {
  url?: string;
  from?: string;
  /** 测试注入。 */
  transport?: Pick<Transporter, 'sendMail'>;
  log?: (message: string) => void;
  /** 前端重置页地址；默认相对路径。 */
  resetBaseUrl?: string;
}

export function createMailer(options: SmtpMailerOptions = {}): Mailer {
  const url = options.url ?? process.env['SMTP_URL']?.trim();
  const from = options.from ?? process.env['SMTP_FROM']?.trim() ?? 'daxe <no-reply@daxe.local>';
  const log = options.log ?? ((message: string) => console.warn(message));
  const base = options.resetBaseUrl ?? process.env['DAEX_RESET_URL'] ?? '/#/reset-password';

  const send = async (mail: PasswordResetMail): Promise<void> => {
    const resetUrl = `${base}?token=${encodeURIComponent(mail.token)}`;
    if (!url && !options.transport) {
      if (process.env['NODE_ENV'] === 'production') {
        throw new Error('生产环境必须配置 SMTP_URL 才能发送邮件');
      }
      // 开发模式：不返回 token 给客户端，只写服务端日志。
      log(`[auth] password reset for ${mail.to}: ${resetUrl} (SMTP_URL 未配置，仅日志)`);
      return;
    }
    const transport =
      options.transport ??
      createTransport({
        url,
        ...(from ? { from } : {}),
      });
    await transport.sendMail({
      from,
      to: mail.to,
      subject: 'daxe 密码重置',
      text: `你好 ${mail.name}，\n\n请在 ${mail.expiresAt} 前打开以下链接重置密码：\n${resetUrl}\n\n如非本人操作请忽略。`,
      ...(mail.resetUrl ? { html: `<p>你好 ${mail.name}，</p><p><a href="${resetUrl}">重置密码</a>（${mail.expiresAt} 前有效）</p>` } : {}),
    });
  };

  const sendInvite = async (mail: TeamInviteMail): Promise<void> => {
    const acceptUrl =
      mail.acceptUrl ??
      `${process.env['DAEX_INVITE_URL'] ?? '/#/teams/invite'}?token=${encodeURIComponent(mail.token)}`;
    if (!url && !options.transport) {
      log(`[teams] invite to=${mail.to} team=${mail.teamName} role=${mail.role}: ${acceptUrl}（SMTP_URL 未配置，仅日志）`);
      return;
    }
    const transport =
      options.transport ??
      createTransport({
        url,
        ...(from ? { from } : {}),
      });
    await transport.sendMail({
      from,
      to: mail.to,
      subject: `邀请你加入 ${mail.teamName}`,
      text: [
        `${mail.invitedBy} 邀请你以 ${mail.role} 身份加入团队 ${mail.teamName}。`,
        `接受邀请：${acceptUrl}`,
        `有效期至：${mail.expiresAt}`,
      ].join('\n'),
    });
  };

  const sendEmailVerification = async (mail: EmailVerificationMail): Promise<void> => {
    if (!url && !options.transport) {
      if (process.env['NODE_ENV'] === 'production') {
        throw new Error('生产环境必须配置 SMTP_URL 才能发送邮件');
      }
      log(`[auth] email verification requested for ${mail.to} (SMTP_URL 未配置，未发送)`);
      return;
    }
    const transport = options.transport ?? createTransport({ url, ...(from ? { from } : {}) });
    await transport.sendMail({
      from,
      to: mail.to,
      subject: '你的 daxe 邮箱验证码',
      text: `你好 ${mail.name}，\n\n你的邮箱验证码是：${mail.token}\n验证码 10 分钟内有效。如非本人操作请忽略。`,
      html: `<p>你好 ${mail.name}，</p><p>你的邮箱验证码是：</p><p style="font-size:28px;font-weight:bold;letter-spacing:8px">${mail.token}</p><p>验证码 10 分钟内有效。如非本人操作请忽略。</p>`,
    });
  };

  return { sendPasswordReset: send, sendTeamInvite: sendInvite, sendEmailVerification };
}
