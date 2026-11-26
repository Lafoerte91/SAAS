import {Bot} from 'grammy'

const token = process.env.TELEGRAM_BOT_TOKEN
if(!token) {
  console.error('Токена нет')
  process.exit(1)
}

const bot = new Bot(token)

for(let i = 1; i <= 50; i++) {
  try {
    await bot.api.createChatInviteLink(-1005943835136, {name: `limit-${i}`})
    console.log("создана ссылка " + i)
  }catch(e) {
    console.error(`${i} - ${e}`)
    break
  }
}