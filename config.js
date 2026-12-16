/* Публичный прокси поиска книг (Yandex Cloud Function).
   Он принимает только GET-запросы поиска и не даёт доступа к данным библиотеки.
   Если разворачиваете копию у себя — укажите здесь адрес своей функции. */
window.BOOKLIB_CONFIG = {
  searchProxy: "https://functions.yandexcloud.net/d4enkcrdfle6h9nrod70"
};
