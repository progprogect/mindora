import { Resend } from 'resend'
import { loadEnv } from '../env.js'
import { GUIDES, type GuideId, type GuideLang } from './guideCart.js'

/** Delivery email of AI Creator Guides: one link per bought guide, in the language of the order. */
const MAIL: Record<
  GuideLang,
  { subject: string; hi: string; intro: string; btn: string; start: string; pay: string; help: string }
> = {
  ru: {
    subject: 'Твои гайды AI Creator Guides',
    hi: 'Спасибо за покупку!',
    intro:
      'Твои гайды на русском языке — скачай их по ссылкам ниже. Ссылки привязаны к твоему заказу, сохрани это письмо.',
    btn: 'Скачать PDF',
    start:
      'С чего начать: открой первую страницу каждого гайда — там короткая инструкция. Все промпты внутри на английском, их можно копировать как есть.',
    pay: 'Оплата прошла через Mindora Academy (Scalion Ltd). Это разовое списание, подписки нет. В выписке: MINDORA ACADEMY.',
    help: 'Вопросы — просто ответь на это письмо.',
  },
  en: {
    subject: 'Your AI Creator Guides',
    hi: 'Thank you for your purchase!',
    intro:
      'Here are your guides in English — download them using the links below. The links are tied to your order, so keep this email.',
    btn: 'Download PDF',
    start:
      'Where to start: open the first page of each guide for a short walkthrough. All prompts inside are in English and can be copied as they are.',
    pay: 'Payment was processed by Mindora Academy (Scalion Ltd). One-time charge, no subscription. Bank statement: MINDORA ACADEMY.',
    help: 'Questions? Just reply to this email.',
  },
  es: {
    subject: 'Tus guías AI Creator Guides',
    hi: '¡Gracias por tu compra!',
    intro:
      'Aquí tienes tus guías en español: descárgalas con los enlaces de abajo. Los enlaces están vinculados a tu pedido, guarda este correo.',
    btn: 'Descargar PDF',
    start:
      'Por dónde empezar: abre la primera página de cada guía, ahí tienes una breve explicación. Todos los prompts están en inglés y se pueden copiar tal cual.',
    pay: 'El pago lo procesó Mindora Academy (Scalion Ltd). Es un cargo único, sin suscripción. En tu extracto: MINDORA ACADEMY.',
    help: '¿Dudas? Responde a este correo.',
  },
  pt: {
    subject: 'Seus guias AI Creator Guides',
    hi: 'Obrigado pela compra!',
    intro:
      'Aqui estão seus guias em português — baixe pelos links abaixo. Os links estão vinculados ao seu pedido, guarde este e-mail.',
    btn: 'Baixar PDF',
    start:
      'Por onde começar: abra a primeira página de cada guia, lá há uma explicação rápida. Todos os prompts estão em inglês e podem ser copiados do jeito que estão.',
    pay: 'O pagamento foi processado pela Mindora Academy (Scalion Ltd). Cobrança única, sem assinatura. No extrato: MINDORA ACADEMY.',
    help: 'Dúvidas? É só responder a este e-mail.',
  },
}

export type GuideLink = { id: GuideId; name: string; url: string }

export function guideLinks(origin: string, sessionId: string, items: readonly GuideId[]): GuideLink[] {
  return items.map((id) => ({
    id,
    name: GUIDES[id].name,
    url: `${origin}/api/guides/download?session_id=${encodeURIComponent(sessionId)}&id=${id}`,
  }))
}

export function renderGuidesEmail(lang: GuideLang, links: GuideLink[]): { subject: string; html: string; text: string } {
  const t = MAIL[lang]
  const rows = links
    .map(
      (l) =>
        `<tr><td style="padding:10px 0;font:600 16px Arial,sans-serif;color:#121214">${l.name}</td>` +
        `<td align="right"><a href="${l.url}" style="background:#ff5a1f;color:#fff;text-decoration:none;font:700 14px Arial,sans-serif;padding:10px 16px;border-radius:8px;display:inline-block">${t.btn}</a></td></tr>`,
    )
    .join('')
  const html =
    `<div style="max-width:560px;margin:0 auto;padding:24px;font:15px/1.5 Arial,sans-serif;color:#121214">` +
    `<h1 style="font-size:22px;margin:0 0 8px">${t.hi}</h1><p>${t.intro}</p>` +
    `<table width="100%" cellspacing="0" cellpadding="0">${rows}</table>` +
    `<p style="margin-top:20px">${t.start}</p>` +
    `<p style="color:#6b6660;font-size:13px">${t.pay}</p>` +
    `<p style="color:#6b6660;font-size:13px">${t.help}</p></div>`
  const text =
    `${t.hi}\n\n${t.intro}\n\n` +
    links.map((l) => `${l.name}: ${l.url}`).join('\n') +
    `\n\n${t.start}\n\n${t.pay}\n${t.help}`
  return { subject: t.subject, html, text }
}

const REPLY_TO = 'support@mindoraacademy.com'

export async function sendGuidesEmail(input: {
  to: string
  lang: GuideLang
  links: GuideLink[]
}): Promise<void> {
  const env = loadEnv()
  const mail = renderGuidesEmail(input.lang, input.links)
  if (!env.AUTH_RESEND_KEY) {
    if (env.NODE_ENV === 'production') throw new Error('AUTH_RESEND_KEY is not configured')
    console.log(`[guides] email → ${input.to} (${input.lang})\n${mail.text}`)
    return
  }
  const resend = new Resend(env.AUTH_RESEND_KEY)
  const { error } = await resend.emails.send({
    from: env.AUTH_EMAIL,
    to: input.to,
    replyTo: REPLY_TO,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  })
  if (error) throw new Error(JSON.stringify(error))
}
