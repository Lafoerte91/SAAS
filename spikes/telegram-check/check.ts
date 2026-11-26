import {Bot} from 'grammy'

const token = process.env.TELEGRAM_BOT_TOKEN
if(!token) {
  console.error('Токена нет')
  process.exit(1)
}

const bot = new Bot(token)

bot.on("chat_member", (ctx) => {
  console.log("chat_member: " + JSON.stringify(ctx.update, null, 2))
})
bot.on("chat_join_request", async(ctx) => {
  console.log("chat_join_request: " + JSON.stringify(ctx.update, null, 2))
  await ctx.api.sendMessage(ctx.chatJoinRequest.user_chat_id, "Тестовый подарок")
  await ctx.approveChatJoinRequest(ctx.chatJoinRequest.from.id)
})
bot.on("my_chat_member", (ctx) => {
  console.log("my_chat_member: " + JSON.stringify(ctx.update, null, 2))
})

bot.start({allowed_updates: ["chat_member", "chat_join_request", "my_chat_member"]})

