# ALTHERA — Front office va Back office

## Talablar
- Node.js 18 yoki yangi versiya (qo'shimcha paket o'rnatish shart emas)

## Ishga tushirish
```
cd althera
ADMIN_PHONE=admin ADMIN_PASSWORD=o'zingiz_parol node server.js
```
- Front office (mijozlar): http://localhost:3000
- Back office (admin): http://localhost:3000/admin

Birinchi ishga tushirishda admin foydalanuvchi yaratiladi. Standart: login `admin`, parol `admin123`. Production uchun albatta `ADMIN_PASSWORD` ni o'zgartiring.

## Imkoniyatlar
- Front office: ro'yxatdan o'tish, kirish, xizmatlarni ko'rish, ariza berish, arizalar holatini kuzatish
- Back office: statistika, arizalar holatini boshqarish, xizmatlarni qo'shish/tahrirlash/o'chirish, foydalanuvchilarni bloklash

## Ma'lumotlar
Ma'lumotlar `data.json` faylida saqlanadi. Katta yuklama uchun SQLite yoki PostgreSQL ga o'tkazish tavsiya etiladi.
