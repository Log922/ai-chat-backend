import "dotenv/config"; // Завантажує змінні з файлу .env (наприклад, GEMINI_API_KEY)
import express from "express"; // Бібліотека для створення вебсервера та маршрутів (API)
import { GoogleGenAI } from "@google/genai"; // Офіційний SDK для роботи з Gemini API

const app = express(); // Створюємо екземпляр сервера Express
app.use(express.json()); // Дозволяємо серверу читати JSON у тілі запитів (req.body)

const PORT = process.env.PORT || 3000; // Порт із .env або 3000 за замовчуванням
const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash"; // Модель Gemini з .env або дефолтна

if (!process.env.GEMINI_API_KEY) {
  console.warn("Warning: GEMINI_API_KEY is not set in .env"); // Попереджаємо, якщо забули ключ API
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY, // Ініціалізуємо клієнт Gemini з нашим ключем
});

// Зберігаємо активні чат-сесії в пам'яті сервера (ключ — sessionId, значення — об'єкт чату)
const chats = new Map();

// ==========================================
// 1. Локальний інструмент: калькулятор
// ==========================================
function calculate(a, b, operation) {
  // Перевіряємо, що обидва аргументи — коректні числа (не NaN і не рядок/об'єкт)
  if (
    typeof a !== "number" ||
    Number.isNaN(a) ||
    typeof b !== "number" ||
    Number.isNaN(b)
  ) {
    throw new Error("Аргументи a та b повинні бути числами");
  }

  // Виконуємо потрібну арифметичну дію
  if (operation === "add") return a + b;
  if (operation === "subtract") return a - b;
  if (operation === "multiply") return a * b;

  if (operation === "divide") {
    if (b === 0) throw new Error("Ділення на нуль неможливе"); // Захист від ділення на нуль
    return a / b;
  }

  throw new Error("Невідома математична операція"); // Якщо передали непідтримувану операцію
}

// Опис інструмента для моделі Gemini (схема аргументів, щоб ШІ знав, як його викликати)
const calculateDeclaration = {
  name: "calculate", // Має збігатися з назвою реальної функції
  description: "Виконує базову математичну операцію з двома числами", // Коли і навіщо викликати
  parametersJsonSchema: {
    type: "object", // Аргументи передаються одним об'єктом
    properties: {
      a: { type: "number", description: "Перше число" },
      b: { type: "number", description: "Друге число" },
      operation: {
        type: "string",
        enum: ["add", "subtract", "multiply", "divide"], // Дозволені лише ці 4 значення
        description: "Операція: додавання, віднімання, множення або ділення",
      },
    },
    required: ["a", "b", "operation"], // Усі три поля обов'язкові
  },
};

// ==========================================
// 2. Зовнішній API: погода (Open-Meteo)
// ==========================================
// Перетворює числовий код погоди (WMO) на зрозумілий опис українською
function weatherCodeToText(code) {
  const map = {
    0: "ясно",
    1: "переважно ясно",
    2: "мінлива хмарність",
    3: "похмуро",
    45: "туман",
    48: "паморозь / туман",
    51: "слабка мряка",
    61: "слабкий дощ",
    63: "помірний дощ",
    65: "сильний дощ",
    71: "слабкий сніг",
    73: "помірний сніг",
    80: "короткочасний дощ",
    95: "гроза",
  };
  return map[code] ?? `код погоди ${code}`; // Якщо коду немає в словнику — повертаємо запасний текст
}

async function getWeather(city) {
  // Перевіряємо, що назва міста — непорожній рядок
  if (typeof city !== "string" || !city.trim()) {
    throw new Error("Потрібно вказати назву міста");
  }

  const cleanCity = city.trim(); // Прибираємо зайві пробіли по краях

  // 1) Отримуємо координати міста через Open-Meteo Geocoding API
  const geoUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
  geoUrl.searchParams.set("name", cleanCity);
  geoUrl.searchParams.set("count", "1"); // Беремо лише найрелевантніший збіг
  geoUrl.searchParams.set("language", "uk");
  geoUrl.searchParams.set("format", "json");

  const geoRes = await fetch(geoUrl); // Робимо HTTP-запит за координатами
  if (!geoRes.ok) {
    throw new Error(`Помилка геокодингу (${geoRes.status})`);
  }

  const geoData = await geoRes.json(); // Перетворюємо відповідь JSON у JS-об'єкт
  const place = geoData.results?.[0]; // Безпечно беремо перший знайдений населений пункт

  // Якщо місто не знайдено — повертаємо структуровану відповідь, щоб модель не вигадувала дані
  if (!place) {
    return {
      found: false,
      city: cleanCity,
      error: "Місто не знайдено",
    };
  }

  // 2) Запитуємо поточну погоду за знайденими координатами
  const weatherUrl = new URL("https://api.open-meteo.com/v1/forecast");
  weatherUrl.searchParams.set("latitude", String(place.latitude));
  weatherUrl.searchParams.set("longitude", String(place.longitude));
  weatherUrl.searchParams.set(
    "current",
    "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code" // Потрібні показники
  );

  const weatherRes = await fetch(weatherUrl); // Робимо запит прогнозу
  if (!weatherRes.ok) {
    throw new Error(`Помилка сервісу погоди (${weatherRes.status})`);
  }

  const weatherData = await weatherRes.json();
  const current = weatherData.current; // Блок поточної погоди

  // Повертаємо зручний об'єкт із даними для моделі
  return {
    found: true,
    city: place.name,
    country: place.country ?? "",
    temperatureC: current?.temperature_2m,
    feelsLikeC: current?.apparent_temperature,
    humidityPercent: current?.relative_humidity_2m,
    windSpeedKmh: current?.wind_speed_10m,
    condition: weatherCodeToText(current?.weather_code),
  };
}

// Опис інструмента погоди для моделі Gemini
const getWeatherDeclaration = {
  name: "getWeather",
  description: "Отримує поточну погоду для вказаного міста",
  parametersJsonSchema: {
    type: "object",
    properties: {
      city: {
        type: "string",
        description: "Назва міста, наприклад Київ, Львів або Запоріжжя",
      },
    },
    required: ["city"],
  },
};

// ==========================================
// 3. Реєстр дозволених інструментів
// ==========================================
// Передаємо в Gemini список доступних функцій
const toolsConfig = [
  {
    functionDeclarations: [calculateDeclaration, getWeatherDeclaration],
  },
];

// Викликає потрібну реальну функцію на сервері за запитом моделі (call)
async function executeToolCall(call) {
  switch (call.name) {
    case "calculate": {
      const { a, b, operation } = call.args ?? {};
      return { result: calculate(a, b, operation) };
    }
    case "getWeather": {
      const { city } = call.args ?? {};
      return await getWeather(city);
    }
    default:
      throw new Error(`Невідомий інструмент: ${call.name}`);
  }
}

// ==========================================
// 4. Endpoint чату з історією та Function Calling
// ==========================================
app.post("/api/chat", async (req, res) => {
  try {
    const { sessionId, message } = req.body; // Дістаємо ID сесії та текст повідомлення з запиту

    // Перевіряємо, що sessionId і message передані та не порожні
    if (
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      typeof message !== "string" ||
      !message.trim()
    ) {
      return res.status(400).json({
        message: "Потрібно передати sessionId та message",
      });
    }

    let chat = chats.get(sessionId); // Шукаємо вже створений чат для цього користувача/сесії

    // Якщо чату ще немає — створюємо новий зі системною інструкцією та інструментами
    if (!chat) {
      chat = ai.chats.create({
        model: MODEL,
        config: {
          systemInstruction: `
            Ти — дружній AI-помічник з програмування.
            Пояснюй складні речі простими словами.
            Наводь короткі приклади.
            Якщо для відповіді потрібні розрахунки або актуальна погода — використовуй доступні інструменти.
            Не вигадуй дані про погоду, якщо інструмент повернув помилку або місто не знайдено.
            Відповідай українською мовою.
          `,
          tools: toolsConfig,
        },
      });

      chats.set(sessionId, chat); // Зберігаємо сесію в Map, щоб пам'ятати історію діалогу
    }

    // Крок 1: надсилаємо повідомлення користувача в чат і чекаємо відповідь моделі
    let response = await chat.sendMessage({
      message,
      config: { tools: toolsConfig },
    });

    const usedTools = []; // Збираємо лог викликів інструментів для відповіді клієнту
    const maxIterations = 5; // Ліміт кроків, щоб модель не зациклилася у викликах функцій
    let step = 0;

    // Крок 2–3: поки модель просить викликати інструменти — виконуємо їх і повертаємо результат у чат
    while (
      response.functionCalls &&
      response.functionCalls.length > 0 &&
      step < maxIterations
    ) {
      step += 1;
      const functionResponseParts = []; // Сюди складемо результати всіх запитаних функцій на цьому кроці

      for (const call of response.functionCalls) {
        let output;

        try {
          output = await executeToolCall(call); // Запускаємо інструмент і отримуємо результат
        } catch (toolError) {
          // Якщо інструмент кинув помилку — передаємо її текст моделі, щоб вона могла коректно відповісти
          output = {
            error: toolError instanceof Error ? toolError.message : "Помилка інструмента",
          };
        }

        usedTools.push({
          name: call.name,
          args: call.args,
          output,
        });

        // Формуємо відповідь інструмента з прив'язкою до id та name виклику
        functionResponseParts.push({
          functionResponse: {
            id: call.id,
            name: call.name,
            response: output,
          },
        });
      }

      // Відправляємо результати функцій назад у модель, щоб вона сформувала фінальну відповідь
      response = await chat.sendMessage({
        message: functionResponseParts,
        config: { tools: toolsConfig },
      });
    }

    // Крок 4: повертаємо клієнту готову текстову відповідь та список використаних інструментів
    res.json({
      sessionId,
      answer: response.text,
      usedTools,
    });
  } catch (error) {
    console.error("Chat error:", error); // Логуємо помилку на сервері для налагодження

    res.status(500).json({
      message: "Не вдалося отримати відповідь від ШІ", // Безпечне повідомлення для клієнта
    });
  }
});

// Запускаємо сервер і виводимо адресу в консоль
app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});