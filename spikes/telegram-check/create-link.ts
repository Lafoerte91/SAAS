import {Bot} from 'grammy'

const token = process.env.TELEGRAM_BOT_TOKEN
if(!token) {
  console.error('Токена нет')
  process.exit(1)
}

const bot = new Bot(token)

const linkTest = await bot.api.createChatInviteLink(-1005943835136, {name: 'test-1'})
console.log(JSON.stringify(linkTest, null, 2))

const linkRequest = await bot.api.createChatInviteLink(-1005943835136, {name: 'test-request', creates_join_request: true})
console.log(JSON.stringify(linkRequest, null, 2))